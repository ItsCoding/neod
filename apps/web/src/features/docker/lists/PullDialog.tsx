import { isDockerImageRef } from "@neo/shared";
import { useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Field, Input, Select } from "@/components/ui/fields";
import { onItsBox } from "@/features/docker/boxes";
import {
	isJobFailure,
	JobErrorText,
	JobLog,
	useJob,
} from "@/features/docker/JobLog";
import { imagesKey, useRegistries } from "@/features/docker/queries";
import { messageOf } from "@/features/docker/useStacks";
import type { MachineBoxes } from "@/features/machines/useMachineBoxes";
import { maintenanceRefreshKeys } from "@/features/maintenance/keys";
import { trpcClient } from "@/lib/trpc";

const POPULAR = [
	"postgres:16-alpine",
	"redis:7-alpine",
	"traefik:v3.1",
	"nginx:1.27-alpine",
];

/** The registry an image name points at (`ghcr.io/owner/name` -> ghcr.io; no host means Docker Hub). */
export function registryOf(ref: string): string {
	const first = ref.split("/")[0] ?? "";
	return ref.includes("/") &&
		(first.includes(".") || first.includes(":") || first === "localhost")
		? first
		: "docker.io";
}

/** `docker pull` as a job: type a name, optionally pick a registry, watch the log. */
export function PullDialog({
	prefill = "",
	box = "local",
	boxes,
	onClose,
}: {
	prefill?: string;
	/** Where the dialog starts: the box of the row or of the filter. */
	box?: string;
	/** With a second box the dialog says, and lets choose, where the image goes. */
	boxes?: MachineBoxes;
	onClose: () => void;
}) {
	const registries = useRegistries();
	const [value, setValue] = useState(prefill);
	const online = (id: string) =>
		id === "local" || boxes?.byId.get(id)?.link === "online";
	const [chosen, setChosen] = useState(box);
	// a box that is away cannot pull
	const target = online(chosen) ? chosen : "local";
	const targetName = boxes?.byId.get(target)?.name;
	const [registry, setRegistry] = useState("auto");
	const [jobId, setJobId] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();
	const { job } = useJob(jobId, {
		invalidate: [imagesKey, ...maintenanceRefreshKeys],
	});
	const failed = isJobFailure(job);
	const done = job?.state === "succeeded";
	const running = jobId !== null && !done && !failed;

	const trimmed = value.trim();
	const ref =
		trimmed.includes(":") && !/:[0-9]+\/[^:]*$/.test(trimmed)
			? trimmed
			: `${trimmed}:latest`;
	const valid = trimmed !== "" && isDockerImageRef(ref);
	const problem =
		trimmed !== "" && !valid
			? "That is not a valid image reference (lowercase name, optional :tag)."
			: undefined;
	const host = registry === "auto" ? registryOf(trimmed) : registry;
	const hasLogin = (registries.data ?? []).some((r) => r.host === host);

	const start = async () => {
		setBusy(true);
		setError(undefined);
		try {
			const result = await trpcClient.docker.images.pull.mutate({
				ref,
				opId: crypto.randomUUID(),
				...onItsBox({ box: target }),
			});
			setJobId(result.jobId);
		} catch (cause) {
			setError(messageOf(cause, "The pull could not be started."));
		} finally {
			setBusy(false);
		}
	};

	return (
		<Dialog
			open
			onOpenChange={(open) => !open && !running && onClose()}
			title="Pull image"
			subtitle="docker pull, then it is available to every stack"
			icon="download"
			size="md"
			persistent={running}
			footer={
				jobId ? (
					<Button variant="primary" disabled={running} onClick={onClose}>
						{running ? "Pulling…" : "Done"}
					</Button>
				) : (
					<>
						<Button onClick={onClose}>Cancel</Button>
						<Button
							variant="primary"
							icon="download"
							disabled={!valid || busy}
							loading={busy}
							onClick={() => void start()}
						>
							Pull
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
							title={`docker pull ${ref}`}
							height={220}
							job={job}
							showError={false}
						/>
						{failed ? (
							<Banner kind="error" title="The pull failed">
								<JobErrorText
									message={job?.message}
									fallback="The job stopped early."
								/>
							</Banner>
						) : null}
						{done ? (
							<Banner kind="success" title={`${ref} is ready`}>
								The image is on {target === "local" ? "this host" : targetName}.
							</Banner>
						) : null}
					</>
				) : (
					<>
						<Field
							label="Image"
							htmlFor="pull-ref"
							error={problem}
							help="Name with an optional tag. Without a tag, :latest is pulled. Use ghcr.io/owner/name for other registries."
						>
							<Input
								id="pull-ref"
								mono
								icon="package"
								value={value}
								invalid={Boolean(problem)}
								placeholder="nginx:1.27-alpine"
								onChange={(e) => setValue(e.target.value)}
								onKeyDown={(e) => {
									if (e.key === "Enter" && valid) void start();
								}}
							/>
						</Field>
						<div className="dkr-quick">
							<span className="dim">Popular</span>
							{POPULAR.map((p) => (
								<button
									type="button"
									key={p}
									className="chip"
									onClick={() => setValue(p)}
								>
									{p}
								</button>
							))}
						</div>
						{boxes?.multi ? (
							<Field label="Pull on" htmlFor="pull-box">
								<Select
									id="pull-box"
									value={target}
									options={boxes.boxes.map((b) => ({
										value: b.id,
										label: online(b.id) ? b.name : `${b.name} (offline)`,
										disabled: !online(b.id),
									}))}
									onChange={(e) => setChosen(e.target.value)}
								/>
							</Field>
						) : null}
						<Field label="Registry" htmlFor="pull-registry">
							<Select
								id="pull-registry"
								value={registry}
								options={[
									{ value: "auto", label: "Detect from the image name" },
									...(registries.data ?? []).map((r) => ({
										value: r.host,
										label: `${r.host} (${r.username})`,
									})),
								]}
								onChange={(e) => setRegistry(e.target.value)}
							/>
						</Field>
						{valid && host !== "docker.io" && !hasLogin ? (
							<p className="help">
								No login is stored for {host}. A private image there needs one
								under Registries.
							</p>
						) : null}
					</>
				)}
				{error ? (
					<Banner kind="error" title="Could not pull">
						{error}
					</Banner>
				) : null}
			</div>
		</Dialog>
	);
}
