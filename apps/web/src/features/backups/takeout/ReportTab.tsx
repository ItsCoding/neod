import {
	TAKEOUT_CROSS_CATEGORIES,
	type TakeoutReportCategory,
	type TakeoutReportFilter,
	type TakeoutReportTiles,
	type TakeoutView,
} from "@neo/shared";
import { useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Empty, Skeleton } from "@/components/ui/empty";
import { Kv } from "@/components/ui/kv";
import { errorText } from "@/lib/errors";
import { formatDateTime, useZone } from "../shell/format";
import { useTakeoutTiles } from "./queries";
import { csvHref, ReportList } from "./ReportList";

const count = (n: number) => n.toLocaleString("en-US");

interface Tile {
	category: TakeoutReportCategory;
	label: string;
	sub?: (t: TakeoutReportTiles) => string | undefined;
}

/** The tiles, in the order of the spec (8.2); the lists of the cross-check need the iCloud archive. */
const TILES: Tile[] = [
	{
		category: "both",
		label: "In both",
		sub: (t) =>
			t.icloudCounts
				? `${count(t.icloudCounts.byRule[0] ?? 0)} same file, ${count(t.icloudCounts.byRule[1] ?? 0)} name and size, ${count((t.icloudCounts.byRule[2] ?? 0) + (t.icloudCounts.byRule[3] ?? 0))} by length or date`
				: undefined,
	},
	{
		category: "only_google",
		label: "Only in Google",
		sub: (t) => {
			const lines: string[] = [];
			const unused = t.icloudRead
				? t.icloudRead.noFile +
					t.icloudRead.assetsDamaged +
					t.icloudRead.filesDamaged
				: 0;
			if (t.icloud === "incomplete")
				lines.push("Not reliable: the iCloud archive is incomplete");
			else if (unused > 0)
				lines.push(
					`${count(unused)} iCloud ${unused === 1 ? "item" : "items"} could not be used, so some may be listed that are in iCloud`,
				);
			if (t.icloudCounts && t.icloudCounts.onlyVariants > 0)
				lines.push(
					`${count(t.icloudCounts.onlyVariants)} edited ${t.icloudCounts.onlyVariants === 1 ? "copy or Live video goes" : "copies or Live videos go"} with them`,
				);
			return lines.length > 0 ? lines.join(". ") : undefined;
		},
	},
	{
		category: "variant",
		label: "Edited copies and Live videos of a match",
		sub: () => "Their original is in both, so they are not new",
	},
	{ category: "only_icloud", label: "Only in iCloud" },
	{
		category: "ambiguous",
		label: "Could be more than one",
		sub: () => "These are left alone",
	},
	{
		category: "date_differs",
		label: "iCloud date differs",
		sub: (t) =>
			t.icloudCounts
				? `${count(t.icloudCounts.differs.high)} sure, ${count(t.icloudCounts.differs.medium)} fairly, ${count(t.icloudCounts.differs.low)} not sure`
				: undefined,
	},
	{
		category: "icloud_cluster",
		label: "Brought into iCloud in one go",
		sub: (t) =>
			t.icloudCounts
				? `${count(t.icloudCounts.inClusters)} without a date of their own, ${t.icloudCounts.clusterThreshold} or more in a minute`
				: undefined,
	},
	{ category: "google_no_date", label: "Google files without a date inside" },
	{
		category: "conflict",
		label: "Dates that disagree",
		sub: () => "Camera and Google differ by over an hour",
	},
	{ category: "json_unmatched", label: "Descriptions without a file" },
];

function Facts({ tiles }: { tiles: TakeoutReportTiles }) {
	const t = tiles.takeout;
	return (
		<Card
			title="The Takeout"
			subtitle="What neod found in it, before it looked at iCloud"
		>
			<Kv
				items={[
					{
						k: "Files",
						value: `${count(t.files)} (${count(t.photos)} photos, ${count(t.videos)} videos)`,
					},
					{
						k: "With a date inside",
						value: `${count(t.withDate)} (${count(t.withoutDate)} without)`,
					},
					{ k: "Descriptions matched", value: count(t.sidecarMatched) },
					{ k: "Without a description file", value: count(t.noJson) },
					{ k: "Favourites", value: count(t.favorited) },
					{ k: "Archived", value: count(t.archived) },
					{ k: "In the trash", value: count(t.trashed) },
					{ k: "With a place", value: count(t.place) },
					{ k: "With a caption", value: count(t.description) },
					{ k: "Live Photos", value: count(t.livePairs) },
					{ k: "No date at all", value: count(t.undated) },
					{ k: "Not read in time", value: count(t.unread) },
				]}
				compact
			/>
			{tiles.years.length > 0 ? (
				<p className="bk-help">
					By year:{" "}
					{tiles.years.map((y) => `${y.year}: ${count(y.count)}`).join(", ")}
				</p>
			) : null}
		</Card>
	);
}

/** The iCloud archive as it was read: what neo got and what it could not use. */
function IcloudFacts({ tiles }: { tiles: TakeoutReportTiles }) {
	const r = tiles.icloudRead;
	if (!r) return null;
	return (
		<Card
			title="The iCloud archive"
			subtitle="What neod read of it for this report"
		>
			<Kv
				items={[
					{ k: "Photos and videos read", value: count(r.assets) },
					{ k: "Without the file on the share", value: count(r.noFile) },
					{
						k: "Files with no entry (deleted or moved photos too)",
						value: count(r.orphans),
					},
					{
						k: "Part of its index that could not be read",
						value:
							r.libraryChars > 0
								? `${((100 * r.skippedChars) / r.libraryChars).toFixed(1)} %`
								: "—",
					},
					{
						k: "Damaged entries that may have taken others with them",
						value: count(r.uncertain),
					},
					{ k: "Entries that were damaged", value: count(r.assetsDamaged) },
					{
						k: "Entries of the file list that were damaged",
						value: count(r.filesDamaged),
					},
					{
						k: "Description files that could not be read",
						value: count(r.xmpUnreadable),
					},
				]}
				compact
			/>
		</Card>
	);
}

const STATUS_TEXT = {
	none: "iCloud is not connected, or its archive is not reachable: the report covers the Takeout alone.",
	absent:
		"iCloud is not connected, or its archive is not reachable: the report covers the Takeout alone.",
	other:
		"The folder of the iCloud archive belongs to another account, so it was not read: the report covers the Takeout alone.",
	unreadable:
		"The index files of the iCloud archive could not be read (they are damaged or too big): the report covers the Takeout alone.",
	no_index:
		"iCloud has not saved its index files yet, so its first copy is not finished: the report covers the Takeout alone.",
	empty:
		"The iCloud archive holds no photos yet, so there is nothing to compare with: the report covers the Takeout alone.",
} as const;

/** The Report tab (spec 8.3 and 11.2): tiles, the list of the open tile, the CSV, and what to know before trusting the numbers. */
export function ReportTab({
	view,
	onAudit,
	auditing,
	problem,
}: {
	view: TakeoutView;
	onAudit: () => void;
	auditing: boolean;
	problem: string | null;
}) {
	const zone = useZone();
	const audit = view.audit;
	const running = view.active !== null;
	const tiles = useTakeoutTiles(audit !== null, audit?.at ?? null);
	const [open, setOpen] = useState<TakeoutReportCategory | null>(null);
	const [filter, setFilter] = useState<TakeoutReportFilter>({});
	const again = (
		<Button
			size="sm"
			icon="refresh"
			loading={auditing}
			{...(running
				? { disabledReason: "Wait until the running job has ended." }
				: {})}
			onClick={onAudit}
		>
			Look again
		</Button>
	);
	const build = (label: string) => (
		<Button
			variant="primary"
			loading={auditing}
			{...(running
				? { disabledReason: "Wait until the running job has ended." }
				: {})}
			onClick={onAudit}
		>
			{label}
		</Button>
	);
	// a run began a report and ended without one: the old numbers are gone, so say it, with why, and a way to go on
	const lost = (reason: string | null) => (
		<Empty
			icon="pie-chart"
			title="There is no report"
			text={`The last run did not finish its report${reason ? `: ${reason}` : "."} Look again to build it.`}
			actions={build("Look again")}
		/>
	);
	if (audit === null && view.auditFailed !== null && !running)
		return lost(view.auditFailed.detail);
	if (audit === null)
		return (
			<Empty
				icon="pie-chart"
				title="No report yet"
				text="neod builds the report from the photos it copied and from the iCloud archive, and changes nothing."
				actions={build("Build the report")}
			/>
		);
	if (tiles.isError)
		return (
			<Banner kind="error" title="Could not read the report">
				{errorText(tiles.error)}
			</Banner>
		);
	if (tiles.isPending) return <Skeleton lines={6} />;
	const data = tiles.data;
	if (!data) {
		if (!running) return lost(view.auditFailed?.detail ?? null);
		return (
			<Empty
				icon="pie-chart"
				title="The report is being made"
				text="It shows here when the run has ended."
			/>
		);
	}
	const crossing = data.icloud === "ok" || data.icloud === "incomplete";
	const shown = TILES.filter(
		(t) => crossing || !TAKEOUT_CROSS_CATEGORIES.includes(t.category),
	);
	const choose = (category: TakeoutReportCategory) => {
		setOpen(open === category ? null : category);
		setFilter({});
	};
	const current = TILES.find((t) => t.category === open);
	return (
		<div className="stack-16">
			{problem ? (
				<Banner kind="error" title="It did not start">
					{problem}
				</Banner>
			) : null}
			{view.auditStale ? (
				<Banner
					kind="warn"
					title="The iCloud archive changed since this report"
				>
					Look again, so that the numbers are of what the archive holds now.
				</Banner>
			) : null}
			{!crossing ? (
				<Banner kind="info" title="Only the Takeout">
					{STATUS_TEXT[data.icloud as keyof typeof STATUS_TEXT] ??
						STATUS_TEXT.none}
				</Banner>
			) : null}
			{data.icloud === "incomplete" ? (
				<Banner kind="warn" title="The iCloud archive is incomplete">
					{data.icloudRead
						? `${count(data.icloudRead.noFile)} of its ${count(data.icloudRead.assets)} photos and videos have no file on the share, and ${count(data.icloudRead.assetsDamaged + data.icloudRead.filesDamaged)} entries were damaged. ${
								data.icloudRead.reasons.includes("skipped") ||
								data.icloudRead.reasons.includes("uncertain")
									? "A damaged part of its index may have hidden more entries. "
									: ""
							}${
								data.icloudRead.reasons.includes("orphans")
									? `${count(data.icloudRead.orphans)} files on the share have no entry. `
									: ""
							}`
						: ""}
					"Only in Google" may list photos that are in iCloud, so do not add
					them anywhere from this list. Look again when iCloud has finished
					copying.
				</Banner>
			) : null}
			{data.takeout.unread > 0 ? (
				<Banner kind="info" title="Some files were not read in time">
					{`${count(data.takeout.unread)} ${data.takeout.unread === 1 ? "file" : "files"} took too long to read (a slow share), so their dates are not in this report. The next import tries again.`}
				</Banner>
			) : null}
			{data.copying ? (
				<Banner kind="info" title="The iCloud archive was being copied">
					Some numbers may have moved while neod read it. Look again when the
					copy has ended.
				</Banner>
			) : null}
			{data.zoneFallback ? (
				<Banner kind="info" title="Times without a zone were read as UTC">
					neod does not know this host's time zone in its worker, so dates a
					camera wrote without one may be off by hours.
				</Banner>
			) : null}
			<Card
				title="The report"
				subtitle={`Made ${formatDateTime(data.at, zone)}`}
				actions={
					<>
						<Button asChild size="sm" icon="download">
							<a href={csvHref("all", {})} download>
								Download everything (CSV)
							</a>
						</Button>
						{again}
					</>
				}
			>
				<div className="bk-pi-tiles">
					{shown.map((tile) => {
						const n = data.lists[tile.category] ?? 0;
						return (
							<button
								key={tile.category}
								type="button"
								className="bk-pi-tile"
								aria-pressed={open === tile.category}
								onClick={() => choose(tile.category)}
							>
								<span className="l">{tile.label}</span>
								<span className="v">{count(n)}</span>
								{tile.sub?.(data) ? (
									<span className="s">{tile.sub(data)}</span>
								) : null}
							</button>
						);
					})}
				</div>
			</Card>
			{open && current ? (
				<Card>
					<ReportList
						category={open}
						title={current.label}
						filter={filter}
						onFilter={setFilter}
						tiles={data}
						stamp={data.at}
					/>
				</Card>
			) : null}
			<IcloudFacts tiles={data} />
			<Facts tiles={data} />
		</div>
	);
}
