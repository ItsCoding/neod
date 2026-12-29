import { IsoName, type MachineDetail } from "@neo/shared";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { NavLink } from "@/components/shell/nav";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { CodeBlock } from "@/components/ui/code-block";
import { Dialog } from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/empty";
import { Field, Input, Select } from "@/components/ui/fields";
import { Progress } from "@/components/ui/progress";
import { RetryButton } from "@/components/ui/retry-button";
import { messageOf } from "@/features/machines/detail/queries";
import { formatBytes } from "@/features/machines/format";
import { isoListKey } from "@/features/machines/queries";
import { useMachineBoxes } from "@/features/machines/useMachineBoxes";
import { trpcClient } from "@/lib/trpc";
import { useWatchJob } from "@/lib/use-watch-job";

const today = () => new Date().toISOString().slice(0, 10).replaceAll("-", "");

function nameError(name: string): string | null {
	if (!name.endsWith(".qcow2")) return "The name ends in .qcow2.";
	return IsoName.safeParse(name).success
		? null
		: "Use letters, digits, dots, dashes and underscores. Start with a letter or a digit.";
}

/**
 * Makes an image of the library from a disk of a machine that is off (`iso.fromDisk`). It opens for a running machine too: what to run before
 * the image is made has to be run while the machine is on. What stays in the image is said in the server's words.
 */
export function MakeImageDialog({
	machine,
	onClose,
}: {
	machine: MachineDetail;
	onClose: () => void;
}) {
	const boxes = useMachineBoxes();
	const plan = useQuery({
		queryKey: ["iso", "from-disk-plan", machine.name],
		queryFn: () => trpcClient.iso.fromDiskPlan.query({ machine: machine.name }),
	});
	const disks = machine.disks.filter((d) => !d.readonly);
	const [target, setTarget] = useState(disks[0]?.target ?? "");
	const [name, setName] = useState(`${machine.name}-${today()}.qcow2`);
	const [picked, setBox] = useState(machine.box);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [jobId, setJobId] = useState<string | null>(null);
	const { job } = useWatchJob(jobId, { invalidate: [isoListKey] });

	const takers = boxes.boxes.filter(
		(b) => b.id === "local" || b.link === "online",
	);
	const disk = disks.find((d) => d.target === target);
	const off = machine.state === "stopped";
	const problem = nameError(name);
	const running =
		jobId !== null &&
		(job === null || job.state === "queued" || job.state === "running");
	const failed =
		job?.state === "failed" ||
		job?.state === "interrupted" ||
		job?.state === "cancelled";
	const finished = job?.state === "succeeded";
	const end = useRef<HTMLDivElement>(null);
	// what goes on and what went wrong stand below the form: in a small window they would be out of sight
	useEffect(() => {
		if (running || failed || error) {
			end.current?.scrollIntoView?.({ block: "nearest" });
		}
	}, [running, failed, error]);

	async function start() {
		setBusy(true);
		setError(null);
		setJobId(null);
		try {
			const started = await trpcClient.iso.fromDisk.mutate({
				machine: machine.name,
				target,
				name,
				...(boxes.multi && picked !== machine.box ? { box: picked } : {}),
			});
			setJobId(started.jobId);
		} catch (failure) {
			setError(messageOf(failure, "The image could not be started."));
		} finally {
			setBusy(false);
		}
	}

	return (
		<Dialog
			open
			onOpenChange={(open) => {
				if (!open) onClose();
			}}
			title="Make an image"
			subtitle={`From a disk of ${machine.name}, to create more machines from. The machine itself stays as it is.`}
			icon="layers"
			size="md"
			footer={
				<>
					<Button onClick={onClose}>{finished ? "Done" : "Close"}</Button>
					{finished ? (
						<Button variant="primary" icon="plus" asChild>
							<NavLink
								href={`/machines/new?source=import&image=${encodeURIComponent(name)}`}
							>
								Create a machine from it
							</NavLink>
						</Button>
					) : (
						<Button
							variant="primary"
							loading={busy}
							disabled={!disk || running || problem !== null || !plan.data}
							disabledReason={
								off ? undefined : `Shut down ${machine.name} first.`
							}
							onClick={() => void start()}
						>
							{failed ? "Try again" : "Make image"}
						</Button>
					)}
				</>
			}
		>
			<div className="stack-16">
				{plan.isError ? (
					<Banner
						kind="error"
						title="Could not read what the image will hold"
						action={
							<RetryButton
								loading={plan.isFetching}
								onClick={() => void plan.refetch()}
							/>
						}
					>
						{plan.error.message}
					</Banner>
				) : plan.data ? (
					finished ? null : (
						<>
							<Banner kind="warn" title="What stays in the image">
								{plan.data.contains}
							</Banner>
							{plan.data.prepare ? (
								<div className="stack-8">
									<p className="t2">
										<b>Before you shut it down.</b> {plan.data.prepare.why}
									</p>
									<CodeBlock lang="sh" code={plan.data.prepare.command} />
								</div>
							) : null}
						</>
					)
				) : (
					<Skeleton lines={4} />
				)}
				{off || finished || running ? null : (
					<Banner kind="info" title={`${machine.name} is not off`}>
						An image is made of a machine that is off. Run the command above,
						shut the machine down, and come back here.
					</Banner>
				)}
				{finished ? (
					<Banner kind="success" title="The image is in the library">
						<span className="mono">{name}</span> is under Disk images.
					</Banner>
				) : (
					<>
						{disks.length > 1 ? (
							<Field label="Disk" htmlFor="image-disk">
								<Select
									id="image-disk"
									value={target}
									disabled={running}
									onChange={(event) => setTarget(event.target.value)}
									options={disks.map((d) => ({
										value: d.target,
										label: `${d.target} · ${formatBytes(d.capacityBytes)}`,
									}))}
								/>
							</Field>
						) : null}
						{disks.length === 0 ? (
							<Banner kind="info">This machine has no disk.</Banner>
						) : null}
						<Field
							label="Name in the library"
							htmlFor="image-name"
							error={problem ?? undefined}
							help={
								disk
									? `The disk holds ${formatBytes(disk.allocationBytes)}. The image is smaller; while it is made, up to three times as much has to be free.`
									: undefined
							}
						>
							<Input
								id="image-name"
								mono
								autoComplete="off"
								spellCheck={false}
								value={name}
								disabled={running}
								invalid={problem !== null}
								onChange={(event) => setName(event.target.value)}
							/>
						</Field>
						{boxes.multi ? (
							<Field label="Library of" htmlFor="image-box">
								<Select
									id="image-box"
									value={picked}
									disabled={running}
									onChange={(event) =>
										setBox(event.target.value as MachineDetail["box"])
									}
									options={takers.map((b) => ({ value: b.id, label: b.name }))}
								/>
							</Field>
						) : null}
					</>
				)}
				{running ? (
					<Progress
						value={job?.progress ?? 0}
						max={100}
						indeterminate={job?.progress == null}
						label={
							job?.steps.find((s) => s.state === "running")?.label ?? "Working"
						}
						right={job?.message ?? ""}
					/>
				) : null}
				{error ? (
					<Banner kind="error" title="The image was not started">
						{error}
					</Banner>
				) : null}
				{failed ? (
					<Banner kind="error" title="The image was not made">
						{job?.message || "The job did not finish."}
					</Banner>
				) : null}
				<div ref={end} />
			</div>
		</Dialog>
	);
}
