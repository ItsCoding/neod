import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/fields";
import { Progress } from "@/components/ui/progress";
import { type Column, List, ListRow, Table } from "@/components/ui/table";
import { formatSize } from "@/features/docker/format";
import { useWideLayout } from "@/features/native/app-host";
import { formatSeconds, type MediaRow, VERDICT_LABEL } from "./tv-versions";

const STATUS: Record<
	MediaRow["status"],
	{ kind: "neutral" | "info" | "success" | "error" | "warn"; label: string }
> = {
	needs: { kind: "neutral", label: "Needs a TV version" },
	queued: { kind: "info", label: "Queued" },
	converting: { kind: "info", label: "Converting" },
	done: { kind: "success", label: "Has a TV version" },
	failed: { kind: "error", label: "Failed" },
	plays: { kind: "success", label: "Plays directly" },
	refused: { kind: "neutral", label: "Refused" },
};

const VERDICT_KIND = {
	audio: "info",
	video: "warn",
	refused: "neutral",
	plays: "success",
} as const;

export interface RowActions {
	onMove: (row: MediaRow) => void;
	onDeleteVersion: (row: MediaRow) => void;
}

function Quality({ row }: { row: MediaRow }) {
	return (
		<div className="tv-quality">
			<span>{`${row.video}, ${row.hdr}`}</span>
			<span className="dim">{row.audio.join(" · ") || "no audio"}</span>
			<span className="dim">{`${formatSize(row.size)}, ${formatSeconds(row.durationSec)}`}</span>
		</div>
	);
}

function Check({ row }: { row: MediaRow }) {
	return (
		<div className="tv-check">
			<Badge kind={VERDICT_KIND[row.verdict.kind]}>
				{VERDICT_LABEL[row.verdict.kind]}
			</Badge>
			{row.verdict.reasons.length > 0 ? (
				<ul>
					{row.verdict.reasons.map((r) => (
						<li key={r}>{r}</li>
					))}
				</ul>
			) : null}
		</div>
	);
}

function StatusCell({ row, actions }: { row: MediaRow; actions: RowActions }) {
	const s = STATUS[row.status];
	const pct = Math.round((row.progress ?? 0) * 100);
	return (
		<div className="tv-status">
			<Badge kind={s.kind}>{s.label}</Badge>
			{row.status === "converting" ? (
				<Progress
					value={pct}
					thin
					ariaLabel={`${row.title} progress`}
					right={`${pct} %`}
				/>
			) : null}
			{row.status === "failed" && row.detail ? (
				<span className="dim">{row.detail}</span>
			) : null}
			{row.status === "done" ? (
				<Button size="sm" onClick={() => actions.onDeleteVersion(row)}>
					Delete TV version
				</Button>
			) : null}
			{row.loose ? (
				<span className="tv-warn">
					Not in a folder of its own: Jellyfin would list the TV version as a
					separate movie.{" "}
					<Button size="sm" variant="link" onClick={() => actions.onMove(row)}>
						Move into own folder
					</Button>
				</span>
			) : null}
			{row.capped ? (
				<span className="tv-warn">
					Very high bitrate: the TV version is capped to the TV's limit and
					loses some detail.
				</span>
			) : null}
		</div>
	);
}

/** The movies that are not "plays directly", with a tick box each (a table, or stacked rows on a phone). */
export function TvVersionsList({
	rows,
	selected,
	onToggle,
	onToggleAll,
	actions,
}: {
	rows: MediaRow[];
	selected: ReadonlySet<string>;
	onToggle: (id: string) => void;
	onToggleAll: (all: boolean) => void;
	actions: RowActions;
}) {
	const wide = useWideLayout();
	const all = rows.length > 0 && rows.every((r) => selected.has(r.id));
	const tick = (r: MediaRow) => (
		<Checkbox
			label=""
			aria-label={`Select ${r.title}`}
			checked={selected.has(r.id)}
			onChange={() => onToggle(r.id)}
		/>
	);
	if (!wide)
		return (
			<List>
				{rows.map((r) => (
					<ListRow
						key={r.id}
						lead={tick(r)}
						title={r.title}
						sub={
							<>
								<Check row={r} />
								<StatusCell row={r} actions={actions} />
							</>
						}
					/>
				))}
			</List>
		);
	const columns: Column<MediaRow>[] = [
		{
			key: "select",
			width: "40px",
			srLabel: "Select",
			head: (
				<Checkbox
					label=""
					aria-label="Select all movies"
					checked={all}
					onChange={(e) => onToggleAll(e.target.checked)}
				/>
			),
			render: tick,
		},
		{
			key: "title",
			label: "Movie",
			render: (r) => (
				<div className="name-2">
					<b>{r.title}</b>
					<span>{r.folder || "(media folder)"}</span>
				</div>
			),
		},
		{ key: "quality", label: "Quality", render: (r) => <Quality row={r} /> },
		{ key: "check", label: "TV check", render: (r) => <Check row={r} /> },
		{
			key: "status",
			label: "Status",
			render: (r) => <StatusCell row={r} actions={actions} />,
		},
	];
	return <Table columns={columns} rows={rows} rowKey={(r) => r.id} compact />;
}
