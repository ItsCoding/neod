import type { Color, JobView, Machine } from "@neo/shared";
import { useQuery } from "@tanstack/react-query";
import { useRouter, useRouterState } from "@tanstack/react-router";
import { useState } from "react";
import { ColourDot } from "@/components/ColourDot";
import { Badge } from "@/components/ui/badge";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Empty, Skeleton } from "@/components/ui/empty";
import { SectionHead } from "@/components/ui/page-header";
import { RetryButton } from "@/components/ui/retry-button";
import { type Column, ResponsiveTable, Tile } from "@/components/ui/table";
import { JobLog, waitsForApproval } from "@/features/docker/JobLog";
import { useMachineColour } from "@/features/machines/useMachineColours";
import { neoCode } from "@/lib/errors";
import { trpcClient } from "@/lib/trpc";
import { errorText, timeAgo } from "../format";
import { jobKindLabel } from "./job-kinds";

export const JOBS_LIST_KEY = ["jobs", "list"] as const;

const STATE_LABEL: Record<JobView["state"], string> = {
	queued: "Queued",
	running: "Running",
	succeeded: "Succeeded",
	failed: "Failed",
	interrupted: "Interrupted",
	cancelled: "Cancelled",
};

type BadgeTone = "info" | "success" | "error" | "neutral";

const STATE_TONE: Record<JobView["state"], BadgeTone> = {
	queued: "info",
	running: "info",
	succeeded: "success",
	failed: "error",
	interrupted: "error",
	cancelled: "neutral",
};

/** Whether `machine` is the one a job's target means. */
type Names = (target: string) => (machine: Machine) => boolean;

const byName: Names = (target) => (machine) => machine.name === target;
/** The folder of a machine's backups: `<name>-<first eight of its id>` (the server's `machineDirName`). */
const byBackupFolder: Names = (target) => (machine) =>
	target.endsWith(`-${machine.id.slice(0, 8).toLowerCase()}`);
/** A disk's export or move: `<name> <disk>`. */
const byNameAndDisk: Names = (target) =>
	byName(target.slice(0, target.lastIndexOf(" ")));

/** The jobs about one machine, by how their target names it. */
const MACHINE_JOBS: Partial<Record<JobView["kind"], Names>> = {
	"machine.create": byName,
	"machine.move": byName,
	"machine.moveback": byName,
	"vm.backup": byName,
	"vm.restore": byName,
	"maintenance.vm.upgrade": byName,
	"vm.backup.folder": byBackupFolder,
	"vm.backup.prune": byBackupFolder,
	"disk.export": byNameAndDisk,
	"machine.disk-move": byNameAndDisk,
};

/** A job's target, with the machine's colour in front when the job is about one. */
function Target({
	job,
	colourOf,
}: {
	job: JobView;
	colourOf: (is: (machine: Machine) => boolean) => Color | undefined;
}) {
	const names = MACHINE_JOBS[job.kind];
	return (
		<>
			{names && job.target ? (
				<ColourDot color={colourOf(names(job.target))} />
			) : null}
			{job.target}
		</>
	);
}

/**
 * The job the address names (`?job=`), for "Open the job" elsewhere: its log, asked of neod by itself because it need not
 * be among the recent ones. Closing takes it out of the address, so the same link leads there again.
 */
function AskedJob() {
	const router = useRouter();
	const search = useRouterState({ select: (s) => s.location.searchStr });
	const pathname = useRouterState({ select: (s) => s.location.pathname });
	const id = new URLSearchParams(search).get("job");
	const job = useQuery({
		queryKey: ["jobs", "get", id],
		queryFn: () => trpcClient.jobs.get.query({ id: id as string }),
		enabled: id !== null,
		retry: false,
		// an id that was looked up before may have been forgotten since
		gcTime: 0,
	});
	if (id === null) return null;
	if (neoCode(job.error) === "NOT_FOUND")
		return <Banner kind="warn" title="This job is no longer kept." />;
	const close = () => {
		const rest = new URLSearchParams(search);
		rest.delete("job");
		const query = rest.toString();
		router.history.replace(`${pathname}${query ? `?${query}` : ""}`);
	};
	return job.data ? <JobLogDialog job={job.data} onClose={close} /> : null;
}

/** An address is read only inside a router: the list is also drawn on its own. */
function AddressedJob() {
	return useRouter({ warn: false }) ? <AskedJob /> : null;
}

/** Settings > System > Jobs: the recent jobs, newest first, each with its log. */
export function JobsHistory() {
	const jobs = useQuery({
		queryKey: JOBS_LIST_KEY,
		queryFn: () => trpcClient.jobs.list.query({}),
	});
	const [viewing, setViewing] = useState<JobView>();
	const colourOf = useMachineColour(
		jobs.data?.some((job) => job.kind in MACHINE_JOBS) === true,
	);

	if (jobs.isPending) return <Skeleton kind="rows" lines={3} />;
	if (jobs.isError)
		return (
			<Banner
				kind="error"
				title="Could not load the jobs"
				action={
					<RetryButton
						loading={jobs.isFetching}
						onClick={() => void jobs.refetch()}
					/>
				}
			>
				{errorText(jobs.error)}
			</Banner>
		);

	const rows = [...jobs.data].sort((a, b) => b.createdAt - a.createdAt);
	// a deploy that stopped for the owner ends its job well, and nothing was deployed
	const badge = (job: JobView) =>
		waitsForApproval(job) ? (
			<Badge kind="warn" dot>
				Waiting for approval
			</Badge>
		) : (
			<Badge kind={STATE_TONE[job.state]} dot>
				{STATE_LABEL[job.state]}
			</Badge>
		);
	const columns: Column<JobView>[] = [
		{
			key: "kind",
			label: "Job",
			render: (job) => <span className="t13">{jobKindLabel(job.kind)}</span>,
		},
		{
			key: "target",
			label: "Target",
			render: (job) => (
				<span className="t12">
					{job.target ? <Target job={job} colourOf={colourOf} /> : "—"}
				</span>
			),
		},
		{ key: "state", label: "State", width: "130px", render: badge },
		{
			key: "started",
			label: "Started",
			width: "120px",
			render: (job) => (
				<span className="t12 muted">{timeAgo(job.createdAt)}</span>
			),
		},
	];

	return (
		<section aria-label="Jobs">
			<SectionHead
				title="Jobs"
				desc="Recent work: deploys, machine changes, uploads and updates. Each job keeps its log."
			/>
			<AddressedJob />
			<ResponsiveTable
				columns={columns}
				rows={rows}
				rowKey={(job) => job.id}
				menu={(job) => [
					{
						label: "View log",
						icon: "list",
						onSelect: () => setViewing(job),
					},
				]}
				lead={() => <Tile icon="list" />}
				title={(job) => jobKindLabel(job.kind)}
				sub={(job) => <Target job={job} colourOf={colourOf} />}
				trail={badge}
				empty={
					<Empty
						icon="list"
						title="No jobs yet"
						text="Work that neod starts shows up here with its log."
					/>
				}
			/>
			{viewing ? (
				<JobLogDialog job={viewing} onClose={() => setViewing(undefined)} />
			) : null}
		</section>
	);
}

function JobLogDialog({ job, onClose }: { job: JobView; onClose: () => void }) {
	const title = `Log · ${jobKindLabel(job.kind)}`;
	return (
		<Dialog
			open
			onOpenChange={(open) => {
				if (!open) onClose();
			}}
			title={title}
			icon="list"
			size="lg"
			footer={<Button onClick={onClose}>Close</Button>}
		>
			<JobLog jobId={job.id} title={title} height={360} />
		</Dialog>
	);
}
