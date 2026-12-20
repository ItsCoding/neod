import type { ImageBuild, ImageBuildState } from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Badge, type BadgeKind } from "@/components/ui/badge";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Empty } from "@/components/ui/empty";
import { Table } from "@/components/ui/table";
import { useToast } from "@/components/ui/toast";
import {
	formatAgo,
	formatDuration,
	formatSize,
} from "@/features/docker/format";
import { JobLog } from "@/features/docker/JobLog";
import {
	imageBuildsKey,
	imageProjectKey,
	imagesKey,
	useImageBuilds,
} from "@/features/docker/queries";
import { messageOf } from "@/features/docker/useStacks";
import { trpcClient } from "@/lib/trpc";

const STATE: Record<ImageBuildState, { kind: BadgeKind; label: string }> = {
	queued: { kind: "neutral", label: "Queued" },
	running: { kind: "info", label: "Building" },
	succeeded: { kind: "success", label: "Succeeded" },
	failed: { kind: "error", label: "Failed" },
	cancelled: { kind: "neutral", label: "Cancelled" },
	removed: { kind: "neutral", label: "Removed" },
};

/** The builds of a project, newest first: build, a log per build, and "Use as latest" for an earlier one. */
export function ImageBuildsTab({ name }: { name: string }) {
	const queryClient = useQueryClient();
	const toast = useToast();
	const builds = useImageBuilds(name);
	const [log, setLog] = useState<ImageBuild | null>(null);
	const [busy, setBusy] = useState<number | "build" | null>(null);

	const refresh = () => {
		void queryClient.invalidateQueries({ queryKey: imageProjectKey(name) });
		void queryClient.invalidateQueries({ queryKey: imageBuildsKey(name) });
		void queryClient.invalidateQueries({ queryKey: imagesKey });
	};
	const build = async () => {
		setBusy("build");
		try {
			const queued = await trpcClient.imageProjects.build.mutate({ name });
			setLog(queued);
			refresh();
		} catch (cause) {
			toast.error(`Could not build ${name}`, cause);
		} finally {
			setBusy(null);
		}
	};
	const moveLatest = async (number: number) => {
		setBusy(number);
		try {
			await trpcClient.imageProjects.useAsLatest.mutate({ name, number });
			toast(`local/${name}:latest is build #${number} now`, {
				kind: "success",
				sub: "Stacks pick it up on their next redeploy",
			});
			refresh();
		} catch (cause) {
			toast.error(`Could not make build #${number} the latest`, cause);
		} finally {
			setBusy(null);
		}
	};

	const rows = builds.data ?? [];
	const shown = log ? (rows.find((b) => b.id === log.id) ?? log) : null;
	return (
		<div className="stack-16">
			<div>
				<Button
					variant="primary"
					icon="wrench"
					loading={busy === "build"}
					onClick={() => void build()}
				>
					Build
				</Button>
			</div>
			{builds.isError ? (
				<Banner kind="error" title="Could not load the builds">
					{messageOf(builds.error, "The server did not answer.")}
				</Banner>
			) : null}
			<Table
				rows={rows}
				rowKey={(b) => b.id}
				empty={
					<Empty
						icon="wrench"
						title="No builds yet"
						text="Build the image to get local/<name>:latest."
					/>
				}
				columns={[
					{
						key: "build",
						label: "Build",
						render: (b) => (
							<span className="cell-name">
								<b className="mono">#{b.number}</b>
								{b.isLatest ? <Badge kind="success">latest</Badge> : null}
							</span>
						),
					},
					{
						key: "state",
						label: "State",
						render: (b) => (
							<span>
								<Badge kind={STATE[b.state].kind} dot>
									{STATE[b.state].label}
								</Badge>
								{b.error ? <span className="dim"> {b.error}</span> : null}
							</span>
						),
					},
					{
						key: "started",
						label: "Started",
						render: (b) => (
							<span className="dim">
								{b.startedAt ? formatAgo(b.startedAt) : "-"}
							</span>
						),
					},
					{
						key: "duration",
						label: "Duration",
						render: (b) => (
							<span className="mono">
								{b.startedAt && b.finishedAt
									? formatDuration(b.finishedAt - b.startedAt)
									: "-"}
							</span>
						),
					},
					{
						key: "size",
						label: "Size",
						render: (b) => (
							<span className="mono">{formatSize(b.sizeBytes)}</span>
						),
					},
					{
						key: "actions",
						srLabel: "Actions",
						align: "r",
						render: (b) => (
							<div className="cell-actions">
								{b.jobId ? (
									<Button size="sm" icon="file-text" onClick={() => setLog(b)}>
										Log
									</Button>
								) : null}
								{b.state === "succeeded" && !b.isLatest ? (
									<Button
										size="sm"
										loading={busy === b.number}
										disabled={busy !== null}
										onClick={() => void moveLatest(b.number)}
									>
										Use as latest
									</Button>
								) : null}
							</div>
						),
					},
				]}
			/>
			{shown?.jobId ? (
				<Card title={`Build #${shown.number}`}>
					<JobLog
						jobId={shown.jobId}
						title={`Build log · local/${name}:b${shown.number}`}
						height={320}
					/>
					{shown.filesNote ? <p className="help">{shown.filesNote}</p> : null}
				</Card>
			) : null}
		</div>
	);
}
