import type { BoxView, MoveCheck } from "@neo/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useEffect, useId, useState } from "react";
import { BoxChip } from "@/components/BoxChip";
import { Icon } from "@/components/icons";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Checkbox } from "@/components/ui/fields";
import {
	FullAccessOnly,
	useJobRefusal,
} from "@/features/access/FullAccessOnly";
import { formatBytes, formatMemoryMiB } from "@/features/machines/format";
import { useMachines, usePower } from "@/features/machines/useMachines";
import { errorText } from "@/lib/errors";
import { trpcClient } from "@/lib/trpc";
import { isJobFinal, useWatchJob } from "@/lib/use-watch-job";
import { JobSteps, StepStatus } from "./JobSteps";
import { blockedReason, canCancel, copyTime, duration } from "./model";
import { useOriginals } from "./queries";

/** What the dialog knows of the machine when it opens; a move that is looked at later is known by its name alone. */
export type MoveSubject = {
	name: string;
	from: string;
	to: string | null;
	vcpus: number;
	memoryMiB: number;
	diskBytes: number;
	/** Whether it ran before the move; not known for a move that is only looked at later. */
	running: boolean | null;
	ip: string | null;
};

type Result = { started?: boolean; address?: string; warnings?: string[] };

function CheckRow({ check }: { check: MoveCheck }) {
	const kind = !check.ok ? "no" : check.warning ? "info" : "ok";
	return (
		<li className={`is-${kind}`}>
			<Icon
				name={
					kind === "ok" ? "check-circle" : kind === "no" ? "x-circle" : "info"
				}
				size="sm"
			/>
			<span>
				<span className="sr-only">
					{kind === "ok" ? "Passed" : kind === "no" ? "Refused" : "Note"}:{" "}
				</span>
				{check.text}
				{check.fix ? <small>{check.fix}</small> : null}
			</span>
		</li>
	);
}

/**
 * What was checked. What needs reading comes first and stays open (refusals with their way out, then notes); what passed is one line
 * that opens, so that the backup and the time off, which the owner decides on, are on the screen.
 */
function Checks({ checks }: { checks: readonly MoveCheck[] }) {
	const [open, setOpen] = useState(false);
	const id = useId();
	const told = [
		...checks.filter((c) => !c.ok),
		...checks.filter((c) => c.ok && c.warning),
	];
	const passed = checks.filter((c) => c.ok && !c.warning);
	const ok = checks.filter((c) => c.ok).length;
	return (
		<ul className="mch-mv-checks" aria-label="Checks">
			{told.map((c) => (
				<CheckRow key={c.id} check={c} />
			))}
			{passed.length > 0 ? (
				<li className="mch-mv-passed">
					<button
						type="button"
						aria-expanded={open}
						aria-controls={id}
						onClick={() => setOpen(!open)}
					>
						<Icon name={open ? "chevron-down" : "chevron-right"} size="sm" />
						{ok === checks.length ? `All ${ok}` : `${ok} of ${checks.length}`}{" "}
						checks passed
					</button>
					<ul id={id} aria-label="Passed checks" hidden={!open}>
						{passed.map((c) => (
							<CheckRow key={c.id} check={c} />
						))}
					</ul>
				</li>
			) : null}
		</ul>
	);
}

/**
 * Moving a machine to the other box: what is looked at first (the server's checks, the backup, how long the machine is off), then the
 * job with its steps, then how it ended. The move is a job of the server: closing the dialog changes nothing about it.
 */
export function MoveDialog({
	subject,
	jobId: running,
	boxes,
	onClose,
	onGoBack,
}: {
	subject: MoveSubject;
	/** A move that runs already is followed instead of asked about. */
	jobId?: string;
	boxes: ReadonlyMap<string, BoxView>;
	onClose: () => void;
	onGoBack: (move: { name: string; from: string; to: string }) => void;
}) {
	const queryClient = useQueryClient();
	const power = usePower();
	const { machines } = useMachines();
	const [jobId, setJobId] = useState(running ?? null);
	const refused = useJobRefusal("machine.move");
	const [backup, setBackup] = useState(true);
	const [ran, setRan] = useState(subject.running);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();
	const { job, linkError } = useWatchJob(jobId, {
		invalidate: [["machines"]],
	});
	const originals = useOriginals(true);
	const { name } = subject;
	const original = originals.data?.find((o) => o.name === name);
	const from = original?.fromBox ?? subject.from;
	const to = original?.toBox ?? subject.to;
	const fromName = boxes.get(from)?.name ?? "its box";
	const toName = (to ? boxes.get(to)?.name : undefined) ?? "the other box";
	const names = { name, from: fromName, to: toName };

	const check = useQuery({
		queryKey: ["machines", "moveCheck", name, to, backup],
		queryFn: () =>
			trpcClient.machines.moveCheck.query({
				name,
				to: to as string,
				backup,
			}),
		enabled: jobId === null && to !== null,
		retry: false,
		// what was true when the dialog was open last says nothing now
		gcTime: 0,
		// the checks on the screen stay until the new ones are there: nothing under the keyboard is taken away
		placeholderData: (previous) => previous,
	});

	// A cancelled move is taken back after its job has said "cancelled": the row of the original goes when that is done.
	const undoing =
		isJobFinal(job) &&
		job?.state !== "succeeded" &&
		original !== undefined &&
		original.state !== "kept";
	const refetchOriginals = originals.refetch;
	useEffect(() => {
		if (!undoing) return;
		const timer = setInterval(() => void refetchOriginals(), 2000);
		return () => clearInterval(timer);
	}, [undoing, refetchOriginals]);

	async function start() {
		if (to === null) return;
		setBusy(true);
		setError(undefined);
		try {
			const started = await trpcClient.machines.move.mutate({
				name,
				to,
				backup,
				opId: crypto.randomUUID(),
			});
			setJobId(started.jobId);
			void queryClient.invalidateQueries({ queryKey: ["machines"] });
		} catch (cause) {
			setError(errorText(cause, "The move did not start."));
			void check.refetch();
		} finally {
			setBusy(false);
		}
	}

	async function cancel() {
		if (!jobId) return;
		setError(undefined);
		try {
			await trpcClient.jobs.cancel.mutate({ id: jobId });
		} catch (cause) {
			setError(errorText(cause, "The move could not be cancelled."));
		}
	}

	const route = (
		<div className="mch-mv-route">
			<BoxChip name={fromName} color={boxes.get(from)?.color ?? "gray"} large />
			<Icon name="arrow-right" size="sm" />
			<BoxChip
				name={toName}
				color={(to ? boxes.get(to)?.color : undefined) ?? "gray"}
				large
			/>
			{subject.diskBytes > 0 ? (
				<span>
					{formatBytes(subject.diskBytes)} disk ·{" "}
					{formatMemoryMiB(subject.memoryMiB)} memory · {subject.vcpus}{" "}
					processors
				</span>
			) : null}
		</div>
	);

	let title = `Move ${name} to ${toName}`;
	let subtitle: string | undefined;
	let icon: "arrow-right" | "check-circle" | "x-circle" = "arrow-right";
	let tone: "bad" | undefined;
	let body: ReactNode;
	let footer: ReactNode;

	if (jobId === null) {
		const checks = check.data?.checks ?? [];
		const blocked = blockedReason(checks);
		const refused = blocked !== undefined;
		// the backup can be the thing that refuses: it must stay switchable then
		const askBackup =
			!refused || !backup || checks.some((c) => !c.ok && c.id === "backup");
		subtitle = !check.data
			? "Looking at both boxes…"
			: refused
				? "It cannot move yet."
				: ran
					? `It stops now and starts again on ${toName}.`
					: `It is off and stays off on ${toName}.`;
		const time = check.data
			? copyTime({
					name,
					running: ran === true,
					backup,
					...check.data,
				})
			: null;
		body = (
			<>
				{route}
				{check.isPending ? (
					<p className="dim" role="status">
						Checking {fromName} and {toName}…
					</p>
				) : check.isError ? (
					<Banner kind="error" title="The checks could not be made">
						{errorText(check.error)}
					</Banner>
				) : (
					<Checks checks={checks} />
				)}
				{refused ? (
					<p className="mch-mv-note">
						<Icon name="alert-triangle" size="sm" />
						<span>
							Nothing was stopped. Fix what is marked red, then try again.
						</span>
					</p>
				) : null}
				{check.data && askBackup ? (
					<div className="mch-mv-opt">
						<Checkbox
							label={`Back up ${name} first`}
							desc={`Recommended. If the backup fails, the move stops and ${name} ${ran ? "starts again" : "stays off"} on ${fromName}.`}
							checked={backup}
							disabled={busy}
							onChange={(event) => setBackup(event.target.checked)}
						/>
					</div>
				) : null}
				{time && !refused ? (
					<>
						<div className="mch-mv-est">
							<Icon name="clock" size="sm" />
							<span>
								<b>{time.title}</b>
								<small>{time.detail}</small>
							</span>
						</div>
						<p className="mch-mv-note">
							<Icon name="info" size="sm" />
							<span>
								The original stays on {fromName}, switched off and locked, until
								you delete it.
							</span>
						</p>
					</>
				) : null}
			</>
		);
		footer = (
			<>
				<Button onClick={onClose}>Cancel</Button>
				<Button
					variant="primary"
					icon="arrow-right"
					loading={busy}
					disabledReason={
						blocked ??
						(check.data && !check.isPlaceholderData
							? undefined
							: "The checks are not done yet")
					}
					onClick={() => void start()}
				>
					Move {name}
				</Button>
			</>
		);
	} else if (!isJobFinal(job)) {
		title = `Moving ${name} to ${toName}`;
		subtitle =
			ran === false
				? `${name} stays off.`
				: `${name} is off until the move is done.`;
		body = (
			<>
				{route}
				<JobSteps job={job} names={names} />
				{linkError ? <Banner kind="warn">{linkError}</Banner> : null}
				{canCancel(job) && !refused ? (
					<p className="mch-mv-note">
						<Icon name="info" size="sm" />
						<span>
							Cancel stops the move, removes the partial copy and leaves {name}{" "}
							on {fromName}
							{ran ? ", running again" : ""}.
						</span>
					</p>
				) : null}
			</>
		);
		footer = (
			<>
				<span className="mch-mv-foot">The move goes on if you close this.</span>
				{!canCancel(job) ? null : refused ? (
					<FullAccessOnly>{refused}</FullAccessOnly>
				) : (
					<Button variant="danger" icon="x" onClick={() => void cancel()}>
						Cancel move
					</Button>
				)}
			</>
		);
	} else if (job?.state === "succeeded") {
		const result = (job.result ?? {}) as Result;
		const copy = machines.find((m) => m.name === name && m.box === to);
		const runs = result.started === true || copy?.state === "running";
		// once it runs after all, that it did not start is not said any more
		const warnings = (result.warnings ?? []).filter(
			(w) => !(copy?.state === "running" && w.includes("did not start")),
		);
		const didNotStart =
			warnings.length > 0 && !result.started && copy?.state === "stopped";
		// the job ticks every step of a move that succeeded, also a start that failed or that nobody asked for
		const shown =
			runs || copy?.state !== "stopped"
				? job
				: {
						...job,
						steps: didNotStart
							? job.steps.map((s) =>
									s.label === "Start" ? { ...s, state: "failed" as const } : s,
								)
							: job.steps.filter((s) => s.label !== "Start"),
					};
		const backedUp = job.steps.some(
			(s) => s.label === "Back up" && s.state === "done",
		);
		icon = didNotStart ? "x-circle" : "check-circle";
		tone = didNotStart ? "bad" : undefined;
		title = didNotStart
			? `${name} did not start on ${toName}`
			: runs
				? `${name} now runs on ${toName}`
				: `${name} is now on ${toName}`;
		body = (
			<>
				{didNotStart ? (
					<Banner kind="warn" title="Both copies exist">
						{warnings.join(" ")}
					</Banner>
				) : warnings.length > 0 ? (
					<Banner kind="warn">{warnings.join(" ")}</Banner>
				) : null}
				<JobSteps job={shown} names={names} />
				<dl className="mch-mv-sum">
					<div>
						<dt>Moved</dt>
						<dd>
							{formatBytes(original?.bytes ?? subject.diskBytes)} in{" "}
							{duration(job.updatedAt - job.createdAt)}
						</dd>
					</div>
					{result.address ? (
						<div>
							<dt>Address</dt>
							<dd className="mono">
								{result.address}
								{result.address === subject.ip ? ", unchanged" : ""}
							</dd>
						</div>
					) : null}
					<div>
						<dt>Original on {fromName}</dt>
						<dd>Off and locked</dd>
					</div>
					<div>
						<dt>Backup</dt>
						<dd>{backedUp ? "Taken before the move" : "Not taken"}</dd>
					</div>
				</dl>
				<p className="dim">
					Keep the original until you are sure everything works. Delete it from
					the Machines list when you are. Until then you can go back.
				</p>
			</>
		);
		footer = (
			<>
				<span className="mch-mv-foot">
					Going back loses what {name} wrote since the move.
				</span>
				{to ? (
					<Button variant="ghost" onClick={() => onGoBack({ name, from, to })}>
						Go back to {fromName}
					</Button>
				) : null}
				{didNotStart ? (
					<Button icon="refresh" onClick={() => void power(name, "start")}>
						Try starting again
					</Button>
				) : null}
				<Button variant="primary" onClick={onClose}>
					Done
				</Button>
			</>
		);
	} else if (job) {
		const cancelled = job.state === "cancelled";
		// neod was restarted: the job is lost, and it says nothing about how the move ended. The machines and originals do.
		const restarted = job.state === "interrupted";
		const at = (box: string | null) =>
			machines.find((m) => m.name === name && m.box === box && !m.offline);
		const here = at(from);
		const there = at(to);
		const arrived =
			!undoing && there !== undefined && original?.state === "kept";
		const now = arrived ? there : here;
		const where = arrived ? toName : fromName;
		// it ran and is off now, or nobody here knows whether it ran: never "nothing changed" then
		const leftOff =
			!undoing &&
			originals.data !== undefined &&
			now?.state === "stopped" &&
			(ran === true || (restarted && ran === null));
		const why = restarted
			? arrived
				? "neod was restarted while it moved."
				: "neod was restarted while it moved. It was not moved."
			: arrived
				? null
				: `Nothing changed. What was copied to ${toName} was removed.`;
		icon = arrived ? "check-circle" : "x-circle";
		tone = arrived ? undefined : "bad";
		title = arrived
			? `${name} is on ${toName}`
			: restarted
				? "neod was restarted during the move"
				: cancelled
					? "Move cancelled"
					: "The move did not finish";
		body = (
			<>
				{undoing ? (
					<Banner
						kind="warn"
						title={
							restarted
								? "neod was restarted while it moved"
								: "neod is still taking it back"
						}
					>
						{restarted
							? `neod is finishing the move or taking it back. The original of ${name} is kept. Home says so if neod cannot.`
							: `The original of ${name} is kept. neod finishes this when both boxes answer, and Home says so if it cannot.`}
					</Banner>
				) : leftOff ? (
					<Banner kind="warn" title={`${name} is on ${where}, switched off`}>
						{restarted ? "neod was restarted while it moved. " : ""}
						{ran
							? "It ran before. Start it when you want it."
							: "Start it if you want it running."}
					</Banner>
				) : now && originals.data ? (
					<Banner
						kind="success"
						title={
							now.state === "running"
								? `${name} is running ${arrived ? "" : "again "}on ${where}`
								: `${name} is on ${where}, switched off`
						}
					>
						{why}
					</Banner>
				) : restarted && originals.data ? (
					<Banner kind="warn" title="neod was restarted while it moved">
						neod cannot see yet where {name} is. This page follows when both
						boxes answer.
					</Banner>
				) : null}
				{arrived ? (
					<p className="dim">The original is kept on {fromName}.</p>
				) : null}
				{!cancelled && !restarted && job.message ? (
					<Banner kind="error" title="Why">
						{job.message}
					</Banner>
				) : null}
				{restarted ? null : <JobSteps job={job} names={names} />}
			</>
		);
		footer = (
			<>
				<Button onClick={onClose}>Close</Button>
				{!undoing && here && !arrived ? (
					<Button
						variant={leftOff ? undefined : "primary"}
						icon="refresh"
						onClick={() => {
							setRan(here.state === "running");
							setJobId(null);
							setError(undefined);
						}}
					>
						Try again
					</Button>
				) : null}
				{leftOff ? (
					<Button
						variant="primary"
						icon="play"
						onClick={() => void power(name, "start")}
					>
						Start {name}
					</Button>
				) : null}
			</>
		);
	}

	return (
		<Dialog
			open
			onOpenChange={(open) => {
				if (!open && !busy) onClose();
			}}
			title={title}
			subtitle={subtitle}
			icon={icon}
			tone={tone}
			footer={footer}
		>
			<div className="mch-mv">
				{jobId === null ? null : (
					<StepStatus job={job} ended={isJobFinal(job) ? title : ""} />
				)}
				{body}
				{error ? (
					<Banner kind="error" title="Not done">
						{error}
					</Banner>
				) : null}
			</div>
		</Dialog>
	);
}
