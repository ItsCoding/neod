import type {
	TakeoutConfidence,
	TakeoutReportCategory,
	TakeoutReportFilter,
	TakeoutReportRow,
	TakeoutReportTiles,
} from "@neo/shared";
import { Badge, type BadgeKind } from "@/components/ui/badge";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { EmptyLine, Skeleton } from "@/components/ui/empty";
import { Select } from "@/components/ui/fields";
import { type Column, Table } from "@/components/ui/table";
import { errorText } from "@/lib/errors";
import { formatDateTime, useZone } from "../shell/format";
import { useTakeoutRows } from "./queries";

const count = (n: number) => n.toLocaleString("en-US");

export const RULE_TEXT: Record<number, string> = {
	1: "Same file",
	2: "Name and size",
	3: "Name and length of the video",
	4: "Name, pixel size and date",
	5: "A copy of it matched",
};

/** Where a best date came from, in words (the worker's names for it). */
export const SOURCE_TEXT: Record<string, string> = {
	DateTimeOriginal: "Date in the photo",
	"quicktime.creationdate": "Date in the video",
	CreateDate: "Date of the file",
	DateTimeDigitized: "Date of the file",
	mvhd: "Date of the video",
	google: "Google",
	filename: "File name",
	"filename-day": "File name (the day only)",
	mtime: "Date of the folder entry",
	icloud: "iCloud",
};

const CONFIDENCE: Record<
	TakeoutConfidence,
	{ label: string; kind: BadgeKind }
> = {
	high: { label: "High", kind: "success" },
	medium: { label: "Medium", kind: "info" },
	low: { label: "Low", kind: "warn" },
};

/** The CSV of a list (or of all of them) with the filter that shows now. */
export function csvHref(
	category: TakeoutReportCategory | "all",
	filter: TakeoutReportFilter,
): string {
	const query = new URLSearchParams({ category });
	if (filter.confidence) query.set("confidence", filter.confidence);
	if (filter.year !== undefined) query.set("year", String(filter.year));
	if (filter.kind) query.set("kind", filter.kind);
	return `/api/backups/takeout/report.csv?${query.toString()}`;
}

/** "5 h 12 min" for a gap in seconds. */
export function gapWords(seconds: number): string {
	const minutes = Math.round(seconds / 60);
	if (minutes < 60) return `${minutes} min`;
	const hours = Math.floor(minutes / 60);
	const rest = minutes % 60;
	return hours >= 48
		? `${Math.round(hours / 24)} days`
		: `${hours} h${rest ? ` ${rest} min` : ""}`;
}

function columnsOf(
	category: TakeoutReportCategory,
	zone: string | undefined,
): Column<TakeoutReportRow>[] {
	const date = (ms: number | null) =>
		ms === null ? "—" : formatDateTime(ms, zone);
	const name: Column<TakeoutReportRow> = {
		key: "name",
		label: "Name",
		// the owner's own text: React writes it as text, whatever is in it
		render: (r) => <span className="mono">{r.name || "—"}</span>,
	};
	const folder: Column<TakeoutReportRow> = {
		key: "folder",
		label: "Folder or album",
		render: (r) => r.folder || "—",
	};
	const icloud: Column<TakeoutReportRow> = {
		key: "icloud",
		label: "iCloud date",
		render: (r) => date(r.icloudDate),
	};
	const best: Column<TakeoutReportRow> = {
		key: "best",
		label: "Best date",
		render: (r) => date(r.bestDate),
	};
	const source: Column<TakeoutReportRow> = {
		key: "source",
		label: "Where it comes from",
		render: (r) => (r.source ? (SOURCE_TEXT[r.source] ?? r.source) : "—"),
	};
	const confidence: Column<TakeoutReportRow> = {
		key: "confidence",
		label: "How sure",
		render: (r) =>
			r.confidence ? (
				<Badge kind={CONFIDENCE[r.confidence].kind}>
					{CONFIDENCE[r.confidence].label}
				</Badge>
			) : (
				"—"
			),
	};
	const rule: Column<TakeoutReportRow> = {
		key: "rule",
		label: "Matched by",
		render: (r) => (r.rule ? (RULE_TEXT[r.rule] ?? String(r.rule)) : "—"),
	};
	switch (category) {
		case "icloud_cluster":
			return [
				{ key: "minute", label: "Minute", render: (r) => date(r.icloudDate) },
				{
					key: "extra",
					label: "Photos and videos",
					align: "r",
					render: (r) => count(r.extra ?? 0),
				},
			];
		case "date_differs":
			return [
				name,
				folder,
				icloud,
				best,
				{
					key: "gap",
					label: "Difference",
					align: "r",
					render: (r) => (r.extra === null ? "—" : gapWords(r.extra)),
				},
				source,
				confidence,
			];
		case "conflict":
			return [
				name,
				folder,
				best,
				{
					key: "gap",
					label: "Google says",
					align: "r",
					render: (r) =>
						r.extra === null ? "—" : `${gapWords(r.extra)} apart`,
				},
				source,
			];
		case "both":
			return [name, folder, icloud, best, source, confidence, rule];
		case "only_icloud":
			return [name, folder, icloud];
		case "variant":
			return [
				name,
				folder,
				best,
				{
					key: "what",
					label: "What it is",
					render: (r) =>
						r.extra === 1
							? "Edited copy"
							: r.extra === 2
								? "Live Photo video"
								: r.extra === 3
									? "Live Photo video (not checked against the photo's date)"
									: "—",
				},
			];
		case "only_google":
			return [
				name,
				folder,
				best,
				source,
				confidence,
				{
					key: "goes",
					label: "Edited copies and videos with it",
					align: "r",
					render: (r) => (r.extra ? count(r.extra) : "—"),
				},
			];
		case "json_unmatched":
			return [name, folder];
		case "ambiguous":
			return [name, folder, best, rule];
		default:
			return [name, folder, best, source, confidence];
	}
}

/** One list of the report: its rows 50 at a time, with its filters and its CSV. */
export function ReportList({
	category,
	title,
	filter,
	onFilter,
	tiles,
	stamp,
}: {
	category: TakeoutReportCategory;
	title: string;
	filter: TakeoutReportFilter;
	onFilter: (filter: TakeoutReportFilter) => void;
	tiles: TakeoutReportTiles;
	stamp: number;
}) {
	const zone = useZone();
	const rows = useTakeoutRows(category, filter, stamp);
	const all = rows.data?.pages.flatMap((p) => p.rows) ?? [];
	const total = rows.data?.pages[0]?.total ?? 0;
	const pick = (key: keyof TakeoutReportFilter, value: string) => {
		const next = { ...filter };
		if (!value) delete next[key];
		else if (key === "year") next.year = Number(value);
		else if (key === "confidence") next.confidence = value as TakeoutConfidence;
		else if (key === "kind") next.kind = value as "photo" | "video";
		onFilter(next);
	};
	const plain = category === "icloud_cluster" || category === "json_unmatched";
	return (
		<section className="stack-12" aria-label={title}>
			<div className="bk-pi-bar">
				<h3>{title}</h3>
				<span className="bk-help">{count(total)}</span>
				<Button asChild size="sm" icon="download">
					<a href={csvHref(category, filter)} download>
						Download CSV
					</a>
				</Button>
			</div>
			{plain ? null : (
				<div className="bk-pi-bar">
					{category === "only_icloud" ? null : (
						<Select
							aria-label="How sure"
							value={filter.confidence ?? ""}
							onChange={(e) => pick("confidence", e.target.value)}
							options={[
								{ value: "", label: "Any confidence" },
								{ value: "high", label: "High" },
								{ value: "medium", label: "Medium" },
								{ value: "low", label: "Low" },
							]}
						/>
					)}
					<Select
						aria-label="Year"
						value={filter.year === undefined ? "" : String(filter.year)}
						onChange={(e) => pick("year", e.target.value)}
						options={[
							{ value: "", label: "Any year" },
							...(category === "only_icloud"
								? tiles.icloudYears
								: tiles.years
							).map((y) => ({
								value: String(y.year),
								label: String(y.year),
							})),
						]}
					/>
					<Select
						aria-label="Kind"
						value={filter.kind ?? ""}
						onChange={(e) => pick("kind", e.target.value)}
						options={[
							{ value: "", label: "Photos and videos" },
							{ value: "photo", label: "Photos" },
							{ value: "video", label: "Videos" },
						]}
					/>
				</div>
			)}
			{rows.isError ? (
				<Banner kind="error" title="Could not read this list">
					{errorText(rows.error)}
				</Banner>
			) : rows.isPending ? (
				<Skeleton lines={5} />
			) : all.length === 0 ? (
				<EmptyLine>
					Nothing in this list{plain ? "" : " with these filters"}.
				</EmptyLine>
			) : (
				<>
					<Table
						columns={columnsOf(category, zone)}
						rows={all}
						rowKey={(r) => String(r.id)}
						compact
					/>
					{rows.hasNextPage ? (
						<Button
							loading={rows.isFetchingNextPage}
							onClick={() => rows.fetchNextPage()}
						>
							Show the next 50
						</Button>
					) : null}
				</>
			)}
		</section>
	);
}
