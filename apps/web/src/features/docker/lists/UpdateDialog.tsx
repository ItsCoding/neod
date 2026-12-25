import { type ImageInfo, isLocalImageRef } from "@neo/shared";
import { useState } from "react";
import { NavLink } from "@/components/shell/nav";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { stackHref } from "@/features/docker/format";
import {
	isJobFailure,
	JobErrorText,
	JobLog,
	useJob,
} from "@/features/docker/JobLog";
import {
	imagesKey,
	stacksKey,
	volumePlacesKey,
} from "@/features/docker/queries";
import { messageOf } from "@/features/docker/useStacks";
import { maintenanceRefreshKeys } from "@/features/maintenance/keys";
import { trpcClient } from "@/lib/trpc";

const shortDigest = (d: string | null | undefined) =>
	d ? d.replace("sha256:", "").slice(0, 12) : "unknown";

/** Pull the newer image behind the same tag and recreate the containers of the stacks that use it. */
export function UpdateDialog({
	image,
	onClose,
}: {
	image: ImageInfo;
	onClose: () => void;
}) {
	const [jobId, setJobId] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();
	const { job } = useJob(jobId, {
		invalidate: [
			imagesKey,
			stacksKey,
			volumePlacesKey,
			...maintenanceRefreshKeys,
		],
	});
	const failed = isJobFailure(job);
	const done = job?.state === "succeeded";
	const running = jobId !== null && !done && !failed;
	const name = `${image.repo ?? image.id.slice(0, 12)}:${image.tag ?? "latest"}`;
	const stacks = image.usedBy;
	/** A `local/` image is built on this host: the update is a newer build, there is nothing to pull. */
	const local = image.repo !== null && isLocalImageRef(image.repo);

	const start = async () => {
		setBusy(true);
		setError(undefined);
		try {
			const result = await trpcClient.docker.images.update.mutate({
				ref: name,
				redeploy: true,
				opId: crypto.randomUUID(),
			});
			setJobId(result.jobId);
		} catch (cause) {
			setError(messageOf(cause, "The update could not be started."));
		} finally {
			setBusy(false);
		}
	};

	return (
		<Dialog
			open
			onOpenChange={(open) => !open && !running && onClose()}
			title={`${local ? "Redeploy" : "Update"} ${image.repo?.split("/").pop() ?? name}`}
			subtitle={
				local
					? `Recreate the containers of ${stacks.join(", ") || "its stacks"} with the newer build`
					: `Pull the new image and redeploy ${stacks.join(", ") || "its stacks"}`
			}
			icon="arrows-up-down"
			size="lg"
			persistent={running}
			footer={
				jobId ? (
					<>
						<Button disabled={running} onClick={onClose}>
							Close
						</Button>
						{done && stacks[0] ? (
							<Button variant="primary" asChild>
								<NavLink href={stackHref(stacks[0])} onFollow={onClose}>
									Open {stacks[0]}
								</NavLink>
							</Button>
						) : null}
					</>
				) : (
					<>
						<Button onClick={onClose}>Not now</Button>
						<Button
							variant="primary"
							icon="rocket"
							loading={busy}
							disabled={busy}
							onClick={() => void start()}
						>
							{local ? "Redeploy" : "Update and redeploy"}
						</Button>
					</>
				)
			}
		>
			<div className="stack-16">
				{jobId ? (
					<>
						<JobLog
							jobId={jobId}
							title={`Update log · ${name}`}
							height={280}
							job={job}
							showError={false}
						/>
						{failed ? (
							<Banner kind="error" title="The update did not finish">
								<JobErrorText
									message={job?.message}
									fallback="The job stopped early."
								/>
							</Banner>
						) : null}
						{done ? (
							<Banner kind="success" title={`${name} is up to date`}>
								The containers were recreated with the new image.
							</Banner>
						) : null}
					</>
				) : (
					<>
						{local ? null : (
							<div className="dkr-verrow">
								<div>
									<span>Current</span>
									<b className="mono">{shortDigest(image.digest)}</b>
								</div>
								<div className="is-new">
									<span>Available</span>
									<b className="mono">
										{shortDigest(image.update?.remoteDigest)}
									</b>
								</div>
							</div>
						)}
						<div className="dkr-box">
							<div>
								<span>Image</span>
								<b className="mono">{name}</b>
							</div>
							<div>
								<span>Stacks</span>
								<b>{stacks.join(", ") || "none"}</b>
							</div>
							<div>
								<span>Plan</span>
								<b>
									{local
										? "recreate the containers that use it; the image is built on this host and is never pulled"
										: `pull ${name}, then recreate the containers that use it`}
								</b>
							</div>
							<div>
								<span>Rollback</span>
								<b>the previous revision is kept; one click to go back</b>
							</div>
						</div>
					</>
				)}
				{error ? (
					<Banner kind="error" title="Could not update">
						{error}
					</Banner>
				) : null}
			</div>
		</Dialog>
	);
}
