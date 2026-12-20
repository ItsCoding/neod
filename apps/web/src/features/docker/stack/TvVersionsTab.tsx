import type { StackDetail } from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Chip } from "@/components/ui/badge";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/dialog";
import { Empty, Skeleton } from "@/components/ui/empty";
import { Progress } from "@/components/ui/progress";
import { RetryButton } from "@/components/ui/retry-button";
import { useToast } from "@/components/ui/toast";
import { formatWhen } from "@/features/docker/format";
import { messageOf } from "@/features/docker/useStacks";
import { useHostInfo } from "@/lib/host";
import { trpcClient } from "@/lib/trpc";
import { useWatchJob } from "@/lib/use-watch-job";
import { ConvertDialog } from "./ConvertDialog";
import { MovePreviewDialog } from "./MovePreviewDialog";
import { TvVersionsList } from "./TvVersionsList";
import {
	canConvert,
	hasWarning,
	type MediaRow,
	mediaKey,
	useMediaList,
} from "./tv-versions";

type Filter = "audio" | "video" | "refused" | "done" | "warnings";

const FILTERS: { id: Filter; label: string }[] = [
	{ id: "audio", label: "Audio fix" },
	{ id: "video", label: "Video fix" },
	{ id: "refused", label: "Refused" },
	{ id: "done", label: "Done" },
	{ id: "warnings", label: "Warnings" },
];

const MATCH: Record<Filter, (r: MediaRow) => boolean> = {
	audio: (r) => r.verdict.kind === "audio" && r.status !== "done",
	video: (r) => r.verdict.kind === "video" && r.status !== "done",
	refused: (r) => r.status === "refused",
	done: (r) => r.status === "done",
	warnings: hasWarning,
};

/**
 * The TV versions tab of a Jellyfin stack (docs/superpowers/specs/2026-11-27-tv-versions-design.md, "What the owner sees"): the
 * movies the TV cannot play directly, what each fix would do, and the queue that makes the TV versions one at a time.
 */
export function TvVersionsTab({ stack }: { stack: StackDetail }) {
	const name = stack.name;
	const toast = useToast();
	const queryClient = useQueryClient();
	const timeZone = useHostInfo().data?.timeZone;
	const list = useMediaList(name);
	const [startedScan, setStartedScan] = useState<string | null>(null);
	const [startedConvert, setStartedConvert] = useState<string | null>(null);
	const scanId = list.data?.scanJob ?? startedScan;
	const convertId = list.data?.convertJob ?? startedConvert;
	const invalidate = [mediaKey(name)];
	const scan = useWatchJob(scanId, { invalidate });
	const convert = useWatchJob(convertId, { invalidate });
	const scanning = scanId !== null && !scan.done;
	const converting = convertId !== null && !convert.done;

	const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
	const [filters, setFilters] = useState<ReadonlySet<Filter>>(new Set());
	const [convertOpen, setConvertOpen] = useState(false);
	const [moveIds, setMoveIds] = useState<string[] | null>(null);
	const [deleting, setDeleting] = useState<MediaRow | null>(null);
	const [error, setError] = useState<string>();

	const data = list.data;
	const rows = data?.rows ?? [];
	const shown =
		filters.size === 0
			? rows
			: rows.filter((r) => [...filters].some((f) => MATCH[f](r)));
	const picked = rows.filter((r) => selected.has(r.id));
	const convertible = picked.filter(canConvert);
	const counts: Record<Filter, number> = {
		audio: rows.filter(MATCH.audio).length,
		video: rows.filter(MATCH.video).length,
		refused: rows.filter(MATCH.refused).length,
		done: rows.filter(MATCH.done).length,
		warnings: rows.filter(MATCH.warnings).length,
	};

	const startScan = async () => {
		setError(undefined);
		try {
			const { jobId } = await trpcClient.media.scan.mutate({ stack: name });
			setStartedScan(jobId);
			void queryClient.invalidateQueries({ queryKey: mediaKey(name) });
		} catch (cause) {
			setError(messageOf(cause, "The scan could not be started."));
		}
	};

	const stop = async () => {
		if (!convertId) return;
		try {
			await trpcClient.media.stop.mutate({ stack: name });
			toast("Conversion stopped", {
				kind: "success",
				sub: "The movie in progress and the rest of the queue go back to “needs”.",
			});
		} catch (cause) {
			setError(messageOf(cause, "The conversion could not be stopped."));
		}
		setStartedConvert(null);
		void queryClient.invalidateQueries({ queryKey: mediaKey(name) });
	};

	const removeVersion = async (row: MediaRow) => {
		try {
			await trpcClient.media.deleteVersion.mutate({ stack: name, id: row.id });
			toast(`TV version of ${row.title} deleted`, { kind: "success" });
		} finally {
			void queryClient.invalidateQueries({ queryKey: mediaKey(name) });
		}
	};

	const toggle = (id: string) =>
		setSelected((s) => {
			const next = new Set(s);
			if (!next.delete(id)) next.add(id);
			return next;
		});
	const toggleFilter = (f: Filter) =>
		setFilters((s) => {
			const next = new Set(s);
			if (!next.delete(f)) next.add(f);
			return next;
		});

	if (list.isError)
		return (
			<Banner
				kind="error"
				title="Could not load the movies"
				action={<RetryButton onClick={() => void list.refetch()} />}
			>
				{messageOf(list.error, "The host did not answer.")}
			</Banner>
		);
	if (!data) return <Skeleton kind="rows" lines={4} />;

	const never =
		data.lastScan === null && rows.length === 0 && data.counts.plays === 0;
	const scanButton = (
		<Button
			variant="primary"
			icon="search"
			loading={scanning}
			disabled={scanning}
			onClick={() => void startScan()}
		>
			{scanning ? "Scanning…" : "Scan"}
		</Button>
	);

	return (
		<div className="tv-tab">
			<div className="dkr-sec-h">
				<h2>
					TV versions
					<small>
						{`${data.counts.plays} movie${data.counts.plays === 1 ? "" : "s"} play directly`}
						{data.lastScan !== null
							? `. Last scan ${formatWhen(data.lastScan, Date.now(), timeZone)}`
							: ". Not scanned yet"}
					</small>
				</h2>
				{scanButton}
			</div>
			{error ? (
				<Banner kind="error" title="Something went wrong">
					{error}
				</Banner>
			) : null}
			{scanning ? (
				<Banner kind="info" title="Scanning the movies">
					<Progress
						value={scan.job?.progress ?? 0}
						indeterminate={scan.job?.progress == null}
						ariaLabel="Scan progress"
						thin
					/>
					{scan.job?.message || "Starting"}
				</Banner>
			) : null}
			{converting ? (
				<Banner
					kind="info"
					title="Making TV versions"
					action={
						<Button size="sm" icon="stop" onClick={() => void stop()}>
							Stop
						</Button>
					}
				>
					{convert.job?.message || "Starting"}
				</Banner>
			) : null}
			{never ? (
				<Empty
					icon="search"
					title="Nothing scanned yet"
					text="Scan the library to see which movies your TV cannot play directly."
					actions={scanButton}
				/>
			) : (
				<>
					<div className="tv-toolbar">
						<div
							className="tv-chips"
							role="toolbar"
							aria-label="Filter the movies"
						>
							{FILTERS.map((f) => (
								<Chip
									key={f.id}
									pressed={filters.has(f.id)}
									count={counts[f.id]}
									onClick={() => toggleFilter(f.id)}
								>
									{f.label}
								</Chip>
							))}
						</div>
						<div className="tv-actions">
							<Button
								variant="primary"
								disabled={convertible.length === 0}
								onClick={() => setConvertOpen(true)}
							>
								{convertible.length > 0
									? `Make TV version (${convertible.length})`
									: "Make TV version"}
							</Button>
							<Button
								disabled={picked.length === 0}
								onClick={() => setMoveIds(picked.map((r) => r.id))}
							>
								Move into own folder
							</Button>
						</div>
					</div>
					{shown.length === 0 ? (
						<Empty
							icon="check-circle"
							title={
								rows.length === 0
									? "Every movie plays directly"
									: "No movies match"
							}
							text={
								rows.length === 0
									? "There is nothing to convert."
									: "Clear a filter to see the others."
							}
						/>
					) : (
						<TvVersionsList
							rows={shown}
							selected={selected}
							onToggle={toggle}
							onToggleAll={(all) =>
								setSelected(all ? new Set(shown.map((r) => r.id)) : new Set())
							}
							actions={{
								onMove: (r) => setMoveIds([r.id]),
								onDeleteVersion: setDeleting,
							}}
						/>
					)}
				</>
			)}
			<ConvertDialog
				stack={name}
				rows={convertible}
				open={convertOpen}
				onOpenChange={setConvertOpen}
				onQueued={(jobId) => {
					setStartedConvert(jobId);
					setSelected(new Set());
				}}
			/>
			<MovePreviewDialog
				stack={name}
				ids={moveIds ?? []}
				open={moveIds !== null}
				onOpenChange={(open) => {
					if (!open) setMoveIds(null);
				}}
				onStarted={() => setSelected(new Set())}
			/>
			<ConfirmDialog
				open={deleting !== null}
				onOpenChange={(open) => {
					if (!open) setDeleting(null);
				}}
				title="Delete the TV version?"
				message={`The TV version of “${deleting?.title ?? ""}” is deleted. The original movie is not touched, and a new TV version can be made again.`}
				confirmLabel="Delete TV version"
				danger
				onConfirm={() => (deleting ? removeVersion(deleting) : undefined)}
			/>
		</div>
	);
}
