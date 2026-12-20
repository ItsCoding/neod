import type {
	TakeoutPlanRow,
	TakeoutPlanRowKind,
	TakeoutPlanSummary,
} from "@neo/shared";
import { type ReactNode, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { EmptyLine, Skeleton } from "@/components/ui/empty";
import { Select } from "@/components/ui/fields";
import { Kv } from "@/components/ui/kv";
import { type Column, Table } from "@/components/ui/table";
import { errorText } from "@/lib/errors";
import { formatBytes, formatDateTime, useZone } from "../shell/format";
import { useTakeoutPlanRows } from "./queries";

const count = (n: number) => n.toLocaleString("en-US");
const photos = (n: number) => `${count(n)} ${n === 1 ? "photo" : "photos"}`;

/** What the preview would do, in words (owner decision D6). Counts only: no name is in here. */
export function PlanFacts({ plan }: { plan: TakeoutPlanSummary }) {
	const { counts, options } = plan;
	const dates = counts.dates;
	const items = [
		...(options.dates
			? [
					{
						k: "Dates fixed",
						value: `${count(dates.high)} sure, ${count(dates.medium)} fairly sure${options.lowConfidence ? `, ${count(dates.low)} not sure` : ""}`,
					},
				]
			: []),
		...(options.places
			? [{ k: "Places added", value: count(counts.places) }]
			: []),
		...(options.descriptions
			? [{ k: "Descriptions added", value: count(counts.descriptions) }]
			: []),
		...(options.favourites
			? [{ k: "Favourites marked in Immich", value: count(counts.favourites) }]
			: []),
		...(options.albums
			? [
					{
						k: "Google albums made in Immich",
						value: `${count(counts.albums)} (${photos(counts.memberships)} in them)`,
					},
				]
			: []),
		...(options.googleOnly
			? [
					{
						k: "Photos only Google has, added to Immich",
						value: `${count(counts.googleOnly.items)} (${formatBytes(counts.googleOnly.bytes)}${counts.googleOnly.archived > 0 ? `, ${count(counts.googleOnly.archived)} archived` : ""})`,
					},
				]
			: []),
	];
	const left = counts.skipped;
	return (
		<>
			<Kv items={items} compact />
			{left.xmp + left.trashed + left.undated + left.lowDate > 0 ? (
				<p className="bk-help">
					Left alone:{" "}
					{[
						left.xmp > 0
							? `${photos(left.xmp)} whose description file neod cannot change safely`
							: null,
						left.trashed > 0
							? `${photos(left.trashed)} in Google's trash`
							: null,
						left.undated > 0 ? `${photos(left.undated)} without a date` : null,
						left.lowDate > 0
							? `${photos(left.lowDate)} with a date that is not sure`
							: null,
					]
						.filter((t) => t !== null)
						.join("; ")}
					.
				</p>
			) : null}
		</>
	);
}

const dateOf = (at: number | null, zone: string | undefined) =>
	at === null ? "—" : formatDateTime(at, zone);

function columns(zone: string | undefined): Column<TakeoutPlanRow>[] {
	return [
		{ key: "name", label: "Photo", render: (r) => r.name || "—" },
		{
			key: "kind",
			label: "What happens",
			render: (r) =>
				r.kind === "google" ? (
					<Badge kind="outline">Added to Immich</Badge>
				) : (
					"Description file changed"
				),
		},
		{
			key: "date",
			label: "Date",
			render: (r) =>
				r.date === null
					? "—"
					: r.oldDate === null
						? dateOf(r.date, zone)
						: `${dateOf(r.oldDate, zone)} → ${dateOf(r.date, zone)}`,
		},
		{
			key: "also",
			label: "Also",
			render: (r) =>
				[
					r.place ? "place" : null,
					r.description ? "description" : null,
					r.favorite ? "favourite" : null,
					r.archived ? "archived" : null,
					r.albums.length > 0 ? `albums: ${r.albums.join(", ")}` : null,
				]
					.filter((t) => t !== null)
					.join(", ") || "—",
		},
		{
			key: "sure",
			label: "How sure",
			render: (r) =>
				r.confidence === "high"
					? "Sure"
					: r.confidence === "medium"
						? "Fairly sure"
						: r.confidence === "low"
							? "Not sure"
							: "—",
		},
	];
}

/** The photos of the preview, 50 at a time: exactly what apply will do, nothing is added at apply. */
export function PlanRows({ plan }: { plan: TakeoutPlanSummary }) {
	const zone = useZone();
	const [kind, setKind] = useState<TakeoutPlanRowKind | "">("");
	const rows = useTakeoutPlanRows(plan.id, kind === "" ? undefined : kind);
	const all = rows.data?.pages.flatMap((p) => p.rows) ?? [];
	return (
		<section className="stack-12" aria-label="The photos of the preview">
			{plan.options.googleOnly ? (
				<Select
					aria-label="Which photos"
					value={kind}
					onChange={(e) => setKind(e.target.value as TakeoutPlanRowKind | "")}
					options={[
						{ value: "", label: "All photos" },
						{ value: "icloud", label: "Photos that are in iCloud" },
						{ value: "google", label: "Photos only Google has" },
					]}
				/>
			) : null}
			{rows.isError ? (
				<Banner kind="error" title="Could not read the preview">
					{errorText(rows.error)}
				</Banner>
			) : rows.isPending ? (
				<Skeleton lines={5} />
			) : all.length === 0 ? (
				<EmptyLine>Nothing to change.</EmptyLine>
			) : (
				<>
					<Table
						columns={columns(zone)}
						rows={all}
						rowKey={(r) => String(r.seq)}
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

/** The preview as a card: what it would do, and the photos behind the numbers. */
export function PlanPreview({
	plan,
	actions,
}: {
	plan: TakeoutPlanSummary;
	actions: ReactNode;
}) {
	const zone = useZone();
	const [open, setOpen] = useState(false);
	return (
		<Card
			title="The preview"
			subtitle={`Made ${formatDateTime(plan.at, zone)} for ${photos(plan.rows)}. Nothing has been changed yet.`}
			actions={actions}
		>
			<div className="stack-12">
				<PlanFacts plan={plan} />
				<Button
					size="sm"
					aria-expanded={open}
					onClick={() => setOpen((v) => !v)}
				>
					{open ? "Hide the photos" : "Show the photos"}
				</Button>
				{open ? <PlanRows plan={plan} /> : null}
			</div>
		</Card>
	);
}
