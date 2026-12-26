import type { ExportFormat, JobView, MachineDetail } from "@neo/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Field, Select } from "@/components/ui/fields";
import { Progress } from "@/components/ui/progress";
import { Segmented } from "@/components/ui/segmented";
import { FullAccessOnly, useViewLevel } from "@/features/access/FullAccessOnly";
import { messageOf, useFeatureIds } from "@/features/machines/detail/queries";
import { formatBytes } from "@/features/machines/format";
import { useRetryWhenAllowed } from "@/lib/allowed-more";
import { neoCode } from "@/lib/errors";
import { trpcClient } from "@/lib/trpc";

const FORMATS: { value: ExportFormat; label: string; help: string }[] = [
	{
		value: "vhdx",
		label: "VHDX",
		help: "Hyper-V, and Windows' Disk Management.",
	},
	{ value: "vmdk", label: "VMDK", help: "VMware and VirtualBox." },
	{
		value: "raw",
		label: "Raw",
		help: "A plain disk image (dd, balenaEtcher). As large as the disk.",
	},
	{
		value: "qcow2-compressed",
		label: "qcow2",
		help: "Compressed qcow2, for another KVM host.",
	},
];

export const exportsKey = ["machines", "exports"] as const;

/**
 * Exports one disk of a machine (`machines.export`; a running one keeps running and is copied as it was at the start):
 * the format, where the file goes (this host's exports folder, which the browser can download from, or the NAS folder
 * when one is set), the job's progress, and the files earlier exports left.
 */
export function ExportDialog({
	machine,
	disk: chosen,
	onClose,
}: {
	machine: MachineDetail;
	/** The disk that is chosen first (Files opens it from one disk's page); without it the first one. */
	disk?: string;
	onClose: () => void;
}) {
	const queryClient = useQueryClient();
	const features = useFeatureIds().data ?? [];
	const nasOn = features.includes("machines.iso-nas");
	const nas = useQuery({
		queryKey: ["iso", "nas"],
		queryFn: () => trpcClient.iso.nas.get.query(),
		enabled: nasOn,
	});
	const nasPath =
		nasOn && nas.data?.mount ? `${nas.data.mount}:/${nas.data.folder}` : null;
	const exports = useQuery({
		queryKey: exportsKey,
		queryFn: () => trpcClient.machines.exports.list.query(),
	});
	const disks = machine.disks.filter((d) => !d.readonly);
	const [target, setTarget] = useState(
		disks.find((d) => d.target === chosen)?.target ?? disks[0]?.target ?? "",
	);
	const [format, setFormat] = useState<ExportFormat>("vmdk");
	const [destination, setDestination] = useState<"exports" | "nas">("exports");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [jobId, setJobId] = useState<string | null>(null);
	const [job, setJob] = useState<JobView | null>(null);

	const [allowed, refused] = useRetryWhenAllowed();
	// biome-ignore lint/correctness/useExhaustiveDependencies: `allowed` is the trigger of a new subscription
	useEffect(() => {
		if (!jobId) return;
		const subscription = trpcClient.jobs.watch.subscribe(
			{ id: jobId },
			{
				onData: (view: JobView) => setJob(view),
				onError: (error) => {
					if (neoCode(error) === "FORBIDDEN") refused();
					setJob(null);
				},
			},
		);
		return () => subscription.unsubscribe();
	}, [jobId, allowed, refused]);

	const finished = job?.state === "succeeded";
	useEffect(() => {
		if (finished) void queryClient.invalidateQueries({ queryKey: exportsKey });
	}, [finished, queryClient]);

	const disk = disks.find((d) => d.target === target);
	const stopped = machine.state === "stopped";
	const running =
		job !== null && (job.state === "queued" || job.state === "running");
	const failed = job?.state === "failed" || job?.state === "interrupted";
	const file = typeof job?.result?.file === "string" ? job.result.file : null;

	async function start() {
		setBusy(true);
		setError(null);
		setJob(null);
		try {
			const result = await trpcClient.machines.export.mutate({
				name: machine.name,
				target,
				format,
				destination,
				opId: crypto.randomUUID(),
			});
			setJobId(result.jobId);
		} catch (failure) {
			setError(messageOf(failure, "The export could not be started."));
		} finally {
			setBusy(false);
		}
	}

	// downloading takes a whole disk away: full access
	const withheld = useViewLevel("machines");

	async function remove(name: string) {
		try {
			await trpcClient.machines.exports.delete.mutate({ file: name });
			await queryClient.invalidateQueries({ queryKey: exportsKey });
		} catch (failure) {
			setError(messageOf(failure, "The file could not be deleted."));
		}
	}

	return (
		<Dialog
			open
			onOpenChange={(open) => {
				if (!open) onClose();
			}}
			title="Export / convert disk"
			subtitle={`${machine.name}`}
			icon="upload"
			size="md"
			footer={
				<>
					<Button onClick={onClose}>{finished ? "Done" : "Close"}</Button>
					{!finished ? (
						<Button
							variant="primary"
							loading={busy}
							disabled={!disk || running || (destination === "nas" && !nasPath)}
							onClick={() => void start()}
						>
							{failed ? "Try again" : "Export"}
						</Button>
					) : null}
				</>
			}
		>
			<div className="stack-16">
				{!stopped ? (
					<Banner kind="info" title={`${machine.name} is running`}>
						The machine keeps running; the copy is the state at the start of the
						export, crash-consistent like pulling the plug: the guest is not
						frozen, unsaved data in its memory is missing, and the filesystem
						may need a check when the copy boots.
					</Banner>
				) : null}
				{disks.length > 1 ? (
					<Field label="Disk" htmlFor="export-disk">
						<Select
							id="export-disk"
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
				<Field label="Format">
					<Segmented
						label="Export format"
						value={format}
						onValueChange={(value) => setFormat(value as ExportFormat)}
						options={FORMATS.map((f) => ({ value: f.value, label: f.label }))}
					/>
					<div className="help">
						{FORMATS.find((f) => f.value === format)?.help}
					</div>
				</Field>
				{nasPath ? (
					<Field label="Save to">
						<Segmented
							label="Destination"
							value={destination}
							onValueChange={(value) =>
								setDestination(value as "exports" | "nas")
							}
							options={[
								{ value: "exports", label: "This host" },
								{ value: "nas", label: "NAS" },
							]}
						/>
						<div className="help">
							{destination === "nas" ? (
								<>
									The NAS folder <span className="mono">{nasPath}</span>.
								</>
							) : (
								"The exports folder of the host. Download it from here."
							)}
						</div>
					</Field>
				) : null}
				{disk ? (
					<p className="dim t12">
						The disk uses {formatBytes(disk.allocationBytes)}. The export needs
						about {formatBytes(disk.allocationBytes * 2)} of free space while it
						runs (a copy and the converted file)
						{stopped
							? "."
							: `, and the same again in the machine storage for the moment of the copy.`}
					</p>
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
					<Banner kind="error" title="The export did not start">
						{error}
					</Banner>
				) : null}
				{failed ? (
					<Banner kind="error" title="The export failed">
						{job?.message || "The export did not finish."}
					</Banner>
				) : null}
				{finished ? (
					<Banner kind="success" title="The export is ready">
						{job?.result?.destination === "nas" ? (
							<>
								Saved to the NAS as <span className="mono">{file}</span>.
							</>
						) : file ? (
							withheld ? (
								<span className="mono">{file}</span>
							) : (
								<a
									href={`/download/export/${encodeURIComponent(file)}`}
									download
								>
									Download {file}
								</a>
							)
						) : null}
					</Banner>
				) : null}

				{(exports.data ?? []).length > 0 ? (
					<div>
						<h4>Earlier exports on this host</h4>
						{withheld ? (
							<FullAccessOnly>
								Downloads are given only with full access.
							</FullAccessOnly>
						) : null}
						<ul className="list" aria-label="Earlier exports">
							{(exports.data ?? []).map((e) => (
								<li key={e.file} className="row between g8">
									<span className="min0">
										{withheld ? (
											<span className="mono">{e.file}</span>
										) : (
											<a
												className="mono"
												href={`/download/export/${encodeURIComponent(e.file)}`}
												download
											>
												{e.file}
											</a>
										)}{" "}
										<span className="dim">{formatBytes(e.sizeBytes)}</span>
									</span>
									<Button
										size="sm"
										variant="ghost"
										aria-label={`Delete ${e.file}`}
										onClick={() => void remove(e.file)}
									>
										Delete
									</Button>
								</li>
							))}
						</ul>
					</div>
				) : null}
			</div>
		</Dialog>
	);
}
