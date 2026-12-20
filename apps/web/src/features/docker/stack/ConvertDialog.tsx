import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Checkbox } from "@/components/ui/fields";
import { useToast } from "@/components/ui/toast";
import { formatSize } from "@/features/docker/format";
import { messageOf } from "@/features/docker/useStacks";
import { trpcClient } from "@/lib/trpc";
import { useWatchJob } from "@/lib/use-watch-job";
import {
	formatSeconds,
	type MediaRow,
	mediaKey,
	VERDICT_LABEL,
} from "./tv-versions";

/**
 * "Make TV version": the estimated time and size per movie and in total (labelled as estimates), and for loose movies a tick to
 * move them into their own folders first (on by default): the move runs as its own job and the conversion is queued when it is over.
 */
export function ConvertDialog({
	stack,
	rows,
	open,
	onOpenChange,
	onQueued,
}: {
	stack: string;
	/** The selected movies that can be converted. */
	rows: MediaRow[];
	open: boolean;
	onOpenChange: (open: boolean) => void;
	onQueued?: (jobId: string) => void;
}) {
	const toast = useToast();
	const queryClient = useQueryClient();
	const ids = rows.map((r) => r.id);
	const loose = rows.filter((r) => r.loose);
	const [moveFirst, setMoveFirst] = useState(true);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();
	const [moveJob, setMoveJob] = useState<string | null>(null);
	const watched = useWatchJob(moveJob, { invalidate: [mediaKey(stack)] });
	const queuing = useRef(false);

	const estimate = useQuery({
		queryKey: [...mediaKey(stack), "estimate", ids],
		queryFn: () => trpcClient.media.estimate.query({ stack, ids }),
		enabled: open && ids.length > 0,
	});
	const byId = new Map((estimate.data ?? []).map((e) => [e.id, e]));
	const totalSeconds = (estimate.data ?? []).reduce((s, e) => s + e.seconds, 0);
	const totalBytes = (estimate.data ?? []).reduce((s, e) => s + e.bytes, 0);

	const queue = async () => {
		setBusy(true);
		setError(undefined);
		try {
			const r = await trpcClient.media.convert.mutate({ stack, ids });
			toast(
				`${r.queued} movie${r.queued === 1 ? "" : "s"} queued for a TV version`,
				{ kind: "success" },
			);
			void queryClient.invalidateQueries({ queryKey: mediaKey(stack) });
			onQueued?.(r.jobId);
			onOpenChange(false);
		} catch (cause) {
			setError(messageOf(cause, "The conversion could not be queued."));
		} finally {
			setBusy(false);
			queuing.current = false;
			setMoveJob(null);
		}
	};

	// the move is over: queue the conversion (or say why not)
	// biome-ignore lint/correctness/useExhaustiveDependencies: runs once when the move job ends
	useEffect(() => {
		if (!moveJob || !watched.done || queuing.current) return;
		queuing.current = true;
		if (watched.job?.state === "succeeded") {
			void queue();
		} else {
			queuing.current = false;
			setBusy(false);
			setMoveJob(null);
			setError(
				`The move did not finish (${watched.job?.message || watched.job?.state}). Untick "Move into own folder first" to convert where they are.`,
			);
		}
	}, [moveJob, watched.done, watched.job]);

	const start = async () => {
		setError(undefined);
		if (moveFirst && loose.length > 0) {
			setBusy(true);
			try {
				const { jobId } = await trpcClient.media.move.mutate({
					stack,
					ids: loose.map((r) => r.id),
				});
				setMoveJob(jobId);
			} catch (cause) {
				setBusy(false);
				setError(messageOf(cause, "The move could not be started."));
			}
			return;
		}
		await queue();
	};

	return (
		<Dialog
			open={open}
			onOpenChange={(next) => {
				if (!busy) onOpenChange(next);
			}}
			title="Make TV version"
			subtitle="A copy named “… - TV.mkv” is made next to each movie. The original is never changed."
			icon="monitor"
			size="lg"
			footer={
				<>
					<Button onClick={() => onOpenChange(false)} disabled={busy}>
						Cancel
					</Button>
					<Button
						variant="primary"
						loading={busy}
						disabled={rows.length === 0}
						onClick={() => void start()}
					>
						{moveJob
							? "Moving the movies…"
							: `Make ${rows.length} TV version${rows.length === 1 ? "" : "s"}`}
					</Button>
				</>
			}
		>
			{error ? (
				<Banner kind="error" title="Could not start">
					{error}
				</Banner>
			) : null}
			<ul className="tv-conv-list">
				{rows.map((r) => {
					const e = byId.get(r.id);
					return (
						<li key={r.id}>
							<b>{r.title}</b>
							<span className="dim">
								{`${VERDICT_LABEL[r.verdict.kind]}${
									e
										? `: about ${formatSeconds(e.seconds)}, ${formatSize(e.bytes)}`
										: ""
								}`}
							</span>
						</li>
					);
				})}
			</ul>
			<p className="dim">
				{estimate.data
					? `Estimated in total: about ${formatSeconds(totalSeconds)} and ${formatSize(totalBytes)}. These are rough estimates; one movie converts at a time.`
					: "Estimating…"}
			</p>
			{loose.length > 0 ? (
				<Checkbox
					label="Move into own folder first"
					desc={`${loose.length} of these ${loose.length === 1 ? "is" : "are"} not in a folder of their own. Jellyfin would list the TV version as a separate movie.`}
					checked={moveFirst}
					onChange={(e) => setMoveFirst(e.target.checked)}
					disabled={busy}
				/>
			) : null}
		</Dialog>
	);
}
