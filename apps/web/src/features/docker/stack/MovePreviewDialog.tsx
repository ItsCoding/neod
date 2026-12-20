import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { useToast } from "@/components/ui/toast";
import { messageOf } from "@/features/docker/useStacks";
import { trpcClient } from "@/lib/trpc";
import { MOVE_WARNING, mediaKey } from "./tv-versions";

/**
 * "Move into own folder": every file and its new path, the warning about Jellyfin's watched state, and the movies that cannot be
 * moved greyed out with their reason. Nothing moves until the owner confirms.
 */
export function MovePreviewDialog({
	stack,
	ids,
	open,
	onOpenChange,
	onStarted,
}: {
	stack: string;
	ids: string[];
	open: boolean;
	onOpenChange: (open: boolean) => void;
	onStarted?: (jobId: string) => void;
}) {
	const toast = useToast();
	const queryClient = useQueryClient();
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();
	const preview = useQuery({
		queryKey: [...mediaKey(stack), "move-preview", ids],
		queryFn: () => trpcClient.media.movePreview.query({ stack, ids }),
		enabled: open && ids.length > 0,
		staleTime: 0,
	});
	const movable = (preview.data ?? []).filter((p) => p.ok);

	const start = async () => {
		setBusy(true);
		setError(undefined);
		try {
			const { jobId } = await trpcClient.media.move.mutate({
				stack,
				ids: movable.map((p) => p.id),
			});
			toast(
				`Moving ${movable.length} movie${movable.length === 1 ? "" : "s"}`,
				{ kind: "success" },
			);
			void queryClient.invalidateQueries({ queryKey: mediaKey(stack) });
			onStarted?.(jobId);
			onOpenChange(false);
		} catch (cause) {
			setError(messageOf(cause, "The move could not be started."));
		} finally {
			setBusy(false);
		}
	};

	return (
		<Dialog
			open={open}
			onOpenChange={(next) => {
				if (!busy) onOpenChange(next);
			}}
			title="Move into own folder"
			subtitle="Each movie and its subtitles and artwork go into a folder named like the movie."
			icon="folder"
			size="lg"
			footer={
				<>
					<Button onClick={() => onOpenChange(false)} disabled={busy}>
						Cancel
					</Button>
					<Button
						variant="primary"
						loading={busy}
						disabled={movable.length === 0}
						onClick={() => void start()}
					>
						{`Move ${movable.length} movie${movable.length === 1 ? "" : "s"}`}
					</Button>
				</>
			}
		>
			<Banner kind="warn" title="Watched state may be lost">
				{MOVE_WARNING}
			</Banner>
			{error ? (
				<Banner kind="error" title="Could not move">
					{error}
				</Banner>
			) : null}
			{preview.isPending ? (
				<p className="dim">Looking at the folders…</p>
			) : null}
			{preview.isError ? (
				<Banner kind="error" title="Could not plan the move">
					{messageOf(preview.error, "Try again in a moment.")}
				</Banner>
			) : null}
			<ul className="tv-move-list">
				{(preview.data ?? []).map((p) =>
					p.ok ? (
						<li key={p.id} className="tv-move">
							<b>{p.title}</b>
							<ul>
								{p.moves.map((m) => (
									<li key={m.from}>
										<code>{m.from}</code> → <code>{m.to}</code>
									</li>
								))}
							</ul>
						</li>
					) : (
						<li key={p.id} className="tv-move is-refused" aria-disabled="true">
							<b>{p.title}</b>
							<span className="dim">{`Not moved: ${p.reason}`}</span>
						</li>
					),
				)}
			</ul>
		</Dialog>
	);
}
