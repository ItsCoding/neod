import type {
	Disk,
	JobView,
	MachineDetail,
	MachinePlace,
	MachinePlaceView,
} from "@neo/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Checkbox, Field, Select } from "@/components/ui/fields";
import { Progress } from "@/components/ui/progress";
import { useJobRefusal } from "@/features/access/FullAccessOnly";
import { detailKey, messageOf } from "@/features/machines/detail/queries";
import { formatBytes } from "@/features/machines/format";
import {
	placeOfDisk,
	placeOptions,
	placeText,
} from "@/features/machines/places";
import { refreshCapacity } from "@/features/machines/queries";
import { useRetryWhenAllowed } from "@/lib/allowed-more";
import { neoCode } from "@/lib/errors";
import { trpcClient } from "@/lib/trpc";
import { useInFrontInterval } from "@/lib/visible-interval";

const JOBS_REFRESH_MS = 5000;
const diskMovesKey = ["machines", "disk-moves"] as const;

const isActive = (job: JobView | null) =>
	job?.state === "queued" || job?.state === "running";

/** The moves of disks that run now, by the machine and disk they are about (`<name> <disk>`). */
export function useDiskMoves(on: boolean) {
	return useQuery({
		queryKey: diskMovesKey,
		queryFn: async (): Promise<JobView[]> =>
			(await trpcClient.jobs.list.query({ active: true })).filter(
				(j) => j.kind === "machine.disk-move",
			),
		enabled: on,
		refetchInterval: useInFrontInterval(JOBS_REFRESH_MS, diskMovesKey),
	});
}

/**
 * Moves one disk of a machine to another place of this server (`machines.disks.move`), or brings one in that lies in a folder neod does
 * not manage. The machine is off meanwhile; closing the dialog does not stop the move, and opening it again shows it.
 */
export function MoveDiskDialog({
	machine,
	disk,
	places,
	running: runningJob,
	onClose,
}: {
	machine: MachineDetail;
	disk: Disk;
	places: MachinePlaceView[];
	/** The move of this disk that runs already. */
	running?: string;
	onClose: () => void;
}) {
	const queryClient = useQueryClient();
	const [from] = useState(() => placeOfDisk(disk));
	const options = placeOptions(places, from);
	const [to, setTo] = useState<MachinePlace | "">(
		options.find((o) => !o.disabled)?.value ?? "",
	);
	const [shutDown, setShutDown] = useState(false);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [jobId, setJobId] = useState<string | null>(runningJob ?? null);
	const [job, setJob] = useState<JobView | null>(null);
	const refused = useJobRefusal("machine.disk-move");

	const [allowed, noAccess] = useRetryWhenAllowed();
	// biome-ignore lint/correctness/useExhaustiveDependencies: `allowed` is the trigger of a new subscription
	useEffect(() => {
		if (!jobId) return;
		const subscription = trpcClient.jobs.watch.subscribe(
			{ id: jobId },
			{
				onData: (view: JobView) => setJob(view),
				onError: (error) => {
					if (neoCode(error) === "FORBIDDEN") noAccess();
					setJob(null);
				},
			},
		);
		return () => subscription.unsubscribe();
	}, [jobId, allowed, noAccess]);

	const running = isActive(job) || (jobId !== null && job === null);
	const done = job?.state === "succeeded";
	const ended = job !== null && !isActive(job);
	useEffect(() => {
		if (!ended) return;
		void refreshCapacity(queryClient);
		void queryClient.invalidateQueries({ queryKey: diskMovesKey });
		void queryClient.invalidateQueries({ queryKey: detailKey(machine.name) });
	}, [ended, queryClient, machine.name]);

	const on = machine.state !== "stopped";
	const target = places.find((p) => p.place === to);
	const full =
		target?.freeBytes != null && target.freeBytes < disk.allocationBytes;
	const blocked =
		refused ??
		(machine.snapshotCount > 0
			? "The machine has snapshots, which belong to where the disk lies now. Delete them first."
			: !target
				? "There is no other place that is connected."
				: full
					? `${target.name} has not enough room for this disk.`
					: on && !shutDown
						? `${machine.name} has to be off for this. Tick the box, or shut it down first.`
						: undefined);

	async function start() {
		if (!to) return;
		setBusy(true);
		setError(null);
		setJob(null);
		setJobId(null);
		try {
			const result = await trpcClient.machines.disks.move.mutate({
				name: machine.name,
				target: disk.target,
				to,
				shutDown: on && shutDown,
				opId: crypto.randomUUID(),
			});
			setJobId(result.jobId);
			void queryClient.invalidateQueries({ queryKey: diskMovesKey });
		} catch (failure) {
			setError(messageOf(failure, "The move could not be started."));
		} finally {
			setBusy(false);
		}
	}

	async function cancel() {
		if (!jobId) return;
		try {
			await trpcClient.jobs.cancel.mutate({ id: jobId });
		} catch (failure) {
			setError(messageOf(failure, "The move could not be stopped."));
		}
	}

	const oldFile =
		typeof job?.result?.oldFile === "string" ? job.result.oldFile : null;

	const said = typeof job?.result?.said === "string" ? job.result.said : null;

	return (
		<Dialog
			open
			onOpenChange={(open) => {
				if (!open) onClose();
			}}
			title="Move disk"
			subtitle={`${machine.name} · ${disk.target}`}
			icon="hard-drive"
			footer={
				<>
					{running ? (
						<Button
							disabledReason={refused ?? undefined}
							onClick={() => void cancel()}
						>
							Stop the move
						</Button>
					) : null}
					<Button onClick={onClose}>{done ? "Done" : "Close"}</Button>
					{!done && !running ? (
						<Button
							variant="primary"
							loading={busy}
							disabledReason={blocked}
							onClick={() => void start()}
						>
							{ended ? "Try again" : "Move disk"}
						</Button>
					) : null}
				</>
			}
		>
			<div className="stack-16">
				{!running && !done ? (
					<>
						<p className="dim">
							{from
								? `The disk lies on ${placeText(from, places)} now and uses ${formatBytes(disk.allocationBytes)}.`
								: `The disk lies in a folder neod does not manage and uses ${formatBytes(disk.allocationBytes)}. neod copies it into its own storage, so that it can be backed up.`}
						</p>
						<Field label="Move to" htmlFor="move-disk-to">
							<Select
								id="move-disk-to"
								value={to}
								onChange={(event) => setTo(event.target.value as MachinePlace)}
								options={options}
							/>
						</Field>
						{on ? (
							<Checkbox
								label={`Shut ${machine.name} down for this`}
								desc="It is off while the disk is copied, and is started again afterwards."
								checked={shutDown}
								onChange={(event) => setShutDown(event.target.checked)}
							/>
						) : null}
						<p className="dim t12">
							{from
								? "The old file stays until you remove it, on the page of this machine in Backups."
								: "The old file is not touched. The end of the move says where it lies."}
						</p>
					</>
				) : null}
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
					<Banner kind="error" title="That did not work">
						{error}
					</Banner>
				) : null}
				{ended && !done ? (
					<Banner
						kind="error"
						title={
							job?.state === "cancelled"
								? "The move was stopped"
								: "The disk was not moved"
						}
					>
						{job?.message || "The move did not finish."}
					</Banner>
				) : null}
				{done ? (
					<Banner kind={said ? "warn" : "success"} title="The disk was moved">
						{said ? `${said}. ` : null}
						{oldFile ? (
							<>
								The old file still lies at{" "}
								<span className="mono">{oldFile}</span>. neod does not remove
								it.
							</>
						) : (
							"The old file is still there. Remove it on the page of this machine in Backups when everything works."
						)}
					</Banner>
				) : null}
			</div>
		</Dialog>
	);
}
