import type { BackupItemView, ItemConfig } from "@neo/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Icon } from "@/components/icons";
import { NavLink } from "@/components/shell/nav";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { mayOpen } from "@/features/access/model";
import { useAccess } from "@/features/access/useAccess";
import { refreshVolumes } from "@/features/docker/queries";
import {
	STILL_LOOKING,
	useOnlyCopy,
} from "@/features/machines/move/OnlyCopyNotice";
import { hasChoice, usePlaces } from "@/features/machines/places";
import { addedBoxes, useBoxes } from "@/features/settings/boxes/queries";
import { errorText } from "@/features/settings/format";
import { useFeatures } from "@/lib/features";
import { useHostInfo } from "@/lib/host";
import { trpcClient } from "@/lib/trpc";
import { useWatchJob } from "@/lib/use-watch-job";
import {
	BACKUPS_KEY,
	refreshBackups,
	useItemActions,
	useItemConfig,
	usePoints,
	useRestoreChain,
} from "../queries";
import { useBackupBlocker } from "../shell/BackupsFrame";
import { formatDateTime, useZone } from "../shell/format";
import { JobSteps } from "../shell/job-progress";
import {
	buildRequest,
	dumpsAfterFiles,
	goLabel,
	initialDraft,
	inPlaceBlocker,
	isMachine,
	isServer,
	type MachineFacts,
	madeOn,
	NEO_KEPT_ASIDE,
	NEO_REPLACED,
	overBlocker,
	RESTORED_DIR,
	type RestoreDraft,
	type RestoreInitial,
	replaces,
	shownBox,
	sortedPoints,
	stepProblem,
	stoppedWord,
} from "./model";
import { firstStep, RESTORE_STEPS, type RestoreStepId } from "./steps";
import { BackupStep } from "./steps/BackupStep";
import { ChangesStep } from "./steps/ChangesStep";
import { ConfirmStep } from "./steps/ConfirmStep";
import { WhatStep } from "./steps/WhatStep";
import { WhereStep } from "./steps/WhereStep";
import type { RestoreContext, StepProps } from "./types";

/** No choice here: the server puts each disk back where it lay, or on the system disk when that data disk is not there. */
const DISK_POOLS: readonly string[] = ["neo-vms"];

function useMachineFacts(item: BackupItemView): MachineFacts | undefined {
	const detail = useQuery({
		queryKey: ["backups", "restore", "machine", item.name],
		enabled: isMachine(item),
		retry: false,
		queryFn: () => trpcClient.machines.get.query({ name: item.name }),
	});
	if (!detail.data) return undefined;
	return {
		id: detail.data.id,
		box: detail.data.box,
		name: detail.data.name,
		state: detail.data.state,
		snapshotCount: detail.data.snapshotCount,
		tpm: detail.data.tpm,
		firmware: detail.data.firmware,
		keptOriginal: detail.data.keptOriginal,
	};
}

const STEP_VIEW: Record<RestoreStepId, (props: StepProps) => React.ReactNode> =
	{
		backup: BackupStep,
		what: WhatStep,
		where: WhereStep,
		changes: ChangesStep,
		confirm: ConfirmStep,
	};

const text = (value: unknown): string | null =>
	typeof value === "string" && value.length > 0 ? value : null;

/** What the result says and where it leads, by kind and choice. `result` is what the (last) job of the restore reported. */
export function Result({
	item,
	draft,
	result,
	config,
	dumps,
	on,
}: {
	item: BackupItemView;
	draft: RestoreDraft;
	result: Record<string, unknown> | null;
	config: ItemConfig | undefined;
	/** The databases that were loaded from their dumps after the files. */
	dumps: readonly string[];
	/** " on <box>" of a restored machine, by the box the job made it on; empty with one box only. */
	on: (box: string) => string;
}) {
	// the folder the job made (or kept the old content in), else the restore area
	const restoredTo = text(result?.restoredTo);
	const keptAside = text(result?.keptAside);
	const filesLink = (path: string | null = restoredTo) => (
		<NavLink
			className="btn btn-secondary"
			href={`/files?path=${encodeURIComponent(path ?? RESTORED_DIR)}`}
		>
			<Icon name="folder" />
			Open the folder in Files
		</NavLink>
	);
	if (isMachine(item)) {
		const name = draft.vm === "new" ? draft.name : item.name;
		return (
			<>
				<Banner kind="success" title="The backup is restored">
					The machine {name} is ready
					{on(text(result?.box) ?? draft.box ?? "local")}.
				</Banner>
				<div className="bk-links">
					<NavLink
						className="btn btn-secondary"
						href={`/machines/${encodeURIComponent(name)}`}
					>
						<Icon name="monitor" />
						Open {name}
					</NavLink>
				</div>
			</>
		);
	}
	if (isServer(item)) {
		const copy = draft.mode === "copy";
		const list = (value: unknown): string[] =>
			Array.isArray(value)
				? value.filter((v): v is string => typeof v === "string")
				: [];
		const landed = list(result?.restoredToAll);
		const aside = list(result?.keptAside);
		// what neod could not place on the server again is on this host, and only there
		const here = list(result?.restoredHere);
		if (copy && here.length > 0)
			return (
				<>
					<Banner
						kind="success"
						title={
							landed.length > 0
								? "The copy is on the server and on this host"
								: "The copy is on this host"
						}
					>
						The originals were not touched.{" "}
						{landed.length > 0 ? `On the server: ${landed.join(", ")}. ` : ""}
						On this host, not on the server: {here.join(", ")}. neod cannot tell
						which volume of the app this belongs to now. The files there belong
						to neod, not to their owners on the server.
					</Banner>
					<div className="bk-links">
						{filesLink(text(result?.restoredHereDir))}
					</div>
				</>
			);
		return copy ? (
			<Banner kind="success" title="The copy is on the server">
				The originals were not touched.{" "}
				{landed.length > 0
					? `The copy is ${landed.join(", ")} on the server.`
					: "The copy is next to each original, as <path>.neo-restored-<date>."}
			</Banner>
		) : (
			<Banner kind="success" title="The backup is restored">
				The server holds the restored content.
				{stoppedWord(item) ? ` ${item.name} was started again.` : ""} The old
				content was renamed to{" "}
				{aside.length > 0
					? aside.join(", ")
					: "<path>.neo-before-restore-<date>"}{" "}
				on the server; delete it when you do not need it.
			</Banner>
		);
	}
	if (draft.what.kind === "paths") {
		if (draft.mode === "copy")
			return (
				<>
					<Banner kind="success" title="The files are restored as a copy">
						They are in {restoredTo ?? RESTORED_DIR}. Nothing that exists now
						was touched.
					</Banner>
					<div className="bk-links">{filesLink()}</div>
				</>
			);
		const where = restoredTo ?? "the folders they are in";
		return (
			<>
				<Banner kind="success" title="The files are restored">
					The picked files in {where} were replaced by the backup's versions.
					{keptAside
						? ` The old versions of the files that were there are in a hidden folder named ${keptAside} at the top of ${where}; delete it when you do not need it.`
						: ""}
					{item.kind === "stack"
						? config?.kind === "stack" && config.stopDuringBackup
							? ` ${item.name} was stopped for the restore and started again.`
							: ` ${item.name} kept running.`
						: ""}
				</Banner>
				<div className="bk-links">
					{item.kind === "stack" && item.links.app ? (
						<NavLink className="btn btn-secondary" href={item.links.app}>
							<Icon name="layers" />
							Open {item.name}
						</NavLink>
					) : item.kind === "host-folders" &&
						restoredTo?.startsWith("/") &&
						!restoredTo.includes(", ") ? (
						filesLink(restoredTo)
					) : null}
				</div>
			</>
		);
	}
	const copy = draft.mode === "copy";
	if (item.kind === "neo")
		return copy ? (
			<>
				<Banner kind="success" title="The files are restored">
					They are in {restoredTo ?? RESTORED_DIR}. neod itself did not change.
				</Banner>
				<div className="bk-links">{filesLink()}</div>
			</>
		) : (
			<>
				<Banner kind="success" title="neod restarts with the backup">
					neod restarts with the data of the chosen backup. Sign in again when
					it is back; Timeline shows whether the swap went through. What is
					replaced ({NEO_REPLACED}) is kept in {keptAside ?? NEO_KEPT_ASIDE}.
					The stacks that were running are started again from the restored
					folders; look at them in Docker.
				</Banner>
				<div className="bk-links">{filesLink(RESTORED_DIR)}</div>
			</>
		);
	if (item.kind === "host-folders")
		return copy ? (
			<>
				<Banner kind="success" title="The copy is ready">
					The original folders were not touched. The copy is in{" "}
					{restoredTo ?? RESTORED_DIR}.
				</Banner>
				<div className="bk-links">{filesLink()}</div>
			</>
		) : (
			<>
				<Banner kind="success" title="The backup is restored">
					The folders hold the restored content. The old files were renamed into{" "}
					{keptAside ?? ".neo-before-restore-…"} (a hidden folder inside the
					folder); delete it when you do not need it.
				</Banner>
				<div className="bk-links">{filesLink()}</div>
			</>
		);
	return (
		<>
			<Banner
				kind="success"
				title={copy ? "The copy is ready" : "The backup is restored"}
			>
				{copy
					? `The original of ${item.name} was not touched.${restoredTo && draft.what.kind === "project-dir" ? ` The copy of the project folder is ${restoredTo}.` : ""}`
					: `${item.name} runs again with the restored content. The old content is kept aside in a hidden folder named .neo-before-restore-… inside each volume and the project folder.${dumps.length > 0 ? ` After the files, the dump of ${dumps.join(", ")} was loaded into the database.` : ""}`}
			</Banner>
			<div className="bk-links">
				{copy ? (
					draft.what.kind === "project-dir" ? (
						filesLink()
					) : (
						<NavLink className="btn btn-secondary" href="/docker/volumes">
							<Icon name="database" />
							Open the volumes in Docker
						</NavLink>
					)
				) : item.links.app ? (
					<NavLink className="btn btn-secondary" href={item.links.app}>
						<Icon name="layers" />
						Open {item.name}
					</NavLink>
				) : null}
			</div>
		</>
	);
}

/**
 * The one restore sheet for every kind of item: Backup, What, Where, (Changes), Confirm, then the job's progress and the result.
 * Opened from Browse with files it starts at Where. A replace asks for the item's full name.
 */
export function RestoreSheet({
	item,
	initial = {},
	onClose,
}: {
	item: BackupItemView;
	initial?: RestoreInitial;
	onClose: () => void;
}) {
	const zone = useZone();
	const serverName = useHostInfo().data?.name;
	const queryClient = useQueryClient();
	const blocker = useBackupBlocker();
	const points = usePoints(item.id);
	const config = useItemConfig(item.id);
	const machine = useMachineFacts(item);
	const places = usePlaces(isMachine(item)).data;
	const { restore } = useItemActions();
	const [draft, setDraft] = useState<RestoreDraft>(() =>
		initialDraft(item, initial),
	);
	const [stepId, setStepId] = useState<RestoreStepId>(() => firstStep(initial));
	const [jobId, setJobId] = useState<string | null>(null);
	// a whole stack restores in several jobs one after the other: the restore is over when the last of them is
	const [chain, setChain] = useState<string | null>(null);
	const [error, setError] = useState<string>();
	const chainView = useRestoreChain(chain);
	const parts = chainView.data;
	const { job } = useWatchJob(parts?.jobIds.at(-1) ?? jobId, {
		invalidate: [BACKUPS_KEY],
	});
	const chainState = parts?.state ?? (chainView.isError ? "failed" : "running");
	useEffect(() => {
		if (chainState !== "running") void refreshBackups(queryClient);
	}, [chainState, queryClient]);
	// a restored machine or stack copy shows up in Machines and Docker without waiting for their own polls
	useEffect(() => {
		if (job?.state !== "succeeded") return;
		void queryClient.invalidateQueries({ queryKey: ["machines"] });
		void queryClient.invalidateQueries({ queryKey: ["docker"] });
	}, [job?.state, queryClient]);

	const sorted = sortedPoints(points.data ?? []);
	const update = (patch: Partial<RestoreDraft>) =>
		setDraft((d) => ({ ...d, ...patch }));
	const overBlock = isMachine(item) ? overBlocker(machine) : null;
	// The boxes are Settings' to show: asked only where this network may open Settings (a hidden app refuses the read, and that is audited).
	const featureOn = useFeatures()?.includes("settings") === true;
	const levels = useAccess()?.levels;
	const boxes = useBoxes({
		enabled: isMachine(item) && featureOn && mayOpen(levels, "settings"),
	});
	const otherBoxes = addedBoxes(boxes.data).map((b) => ({
		id: b.id,
		name: b.name,
	}));
	// The backup is pinned as soon as the list is in: one that arrives while the sheet is open is offered in the first step and
	// never taken by itself. A chosen one that left the list is said to be gone there, and another is chosen by hand.
	const newest = sorted[0]?.pointId;
	if (draft.pointId === null && newest) update({ pointId: newest });
	const gone =
		draft.pointId !== null &&
		points.data !== undefined &&
		!points.data.some((p) => p.pointId === draft.pointId);
	if (gone && jobId === null && stepId !== "backup") setStepId("backup");
	const effective: RestoreDraft = {
		...draft,
		pointId: draft.pointId ?? newest ?? null,
		box: shownBox(draft.box, machine, otherBoxes),
	};
	const ctx: RestoreContext = {
		points: points.data ?? [],
		pointsPending: points.isPending,
		pointsError: points.isError ? errorText(points.error) : null,
		config: config.data,
		machine,
		blocker,
		overBlock,
		pools: DISK_POOLS,
		dataDisks: hasChoice(places),
		boxes: otherBoxes,
		serverName,
		zone,
		paths: initial.paths ?? [],
	};
	const index = Math.max(
		0,
		RESTORE_STEPS.findIndex((s) => s.id === stepId),
	);
	const last = index === RESTORE_STEPS.length - 1;
	// a restore over the machine that replaces its UEFI and TPM state waits until neod has looked whether it is the only copy
	const onlyCopy = useOnlyCopy(
		machine,
		last && isMachine(item) && effective.vm === "over" && effective.firmware,
	);
	const problem = gone
		? "Choose a backup."
		: (stepProblem(stepId, item, effective, {
				blocker,
				overBlock,
				inPlaceBlock: inPlaceBlocker(
					item,
					config.data,
					effective.what,
					points.data?.find((p) => p.pointId === effective.pointId),
				),
			}) ?? (last && onlyCopy.waiting ? STILL_LOOKING : null));
	const replace = replaces(item, effective);

	const chained = chain !== null;
	const jobFailed = job?.state === "failed" || job?.state === "interrupted";
	const running =
		jobId !== null &&
		(chained
			? chainState === "running" && !jobFailed
			: job === null || job.state === "queued" || job.state === "running");
	const done = chained
		? chainState === "succeeded" && job?.state === "succeeded"
		: job?.state === "succeeded";
	const failed = chained ? chainState === "failed" || jobFailed : jobFailed;
	const failMessage =
		(chained ? parts?.message : null) ||
		job?.message ||
		"The restore did not finish.";
	const phase =
		jobId === null ? "form" : done ? "done" : failed ? "fail" : "run";
	// a restore that ends, well or not, may have made volumes and stopped or started containers
	useEffect(() => {
		if (phase === "done" || phase === "fail") refreshVolumes(queryClient);
	}, [phase, queryClient]);

	const start = async () => {
		setError(undefined);
		const request = buildRequest(item, effective, {
			poolChoice: DISK_POOLS.length > 1,
			loadDumps:
				dumpsAfterFiles(
					item,
					effective,
					sorted.find((p) => p.pointId === effective.pointId),
				).length > 0,
		});
		if (!request) return;
		try {
			const started = await restore.mutateAsync(request);
			setChain(started.chain ?? null);
			setJobId(started.jobId);
		} catch (cause) {
			setError(errorText(cause));
		}
	};
	const retry = () => {
		setJobId(null);
		setChain(null);
		void start();
	};
	const View = STEP_VIEW[stepId];
	const point = sorted.find((p) => p.pointId === effective.pointId);
	const subtitle = `${item.name} · from the backup repository${point ? ` · ${formatDateTime(point.at, zone)}` : ""}`;
	return (
		<Dialog
			open
			onOpenChange={(open) => !open && onClose()}
			title={`Restore ${item.name}`}
			subtitle={subtitle}
			icon="undo"
			size="lg"
			phone="full"
			footer={
				phase === "form" ? (
					<>
						<Button
							onClick={() =>
								index === 0
									? onClose()
									: setStepId(RESTORE_STEPS[index - 1]?.id ?? "backup")
							}
						>
							{index === 0 ? "Cancel" : "Back"}
						</Button>
						{last ? (
							<Button
								variant={replace ? "danger" : "primary"}
								solid={replace}
								icon="undo"
								loading={restore.isPending}
								{...(problem ? { disabledReason: problem } : {})}
								onClick={() => void start()}
							>
								{goLabel(item, effective)}
							</Button>
						) : (
							<Button
								variant="primary"
								{...(problem ? { disabledReason: problem } : {})}
								onClick={() =>
									setStepId(RESTORE_STEPS[index + 1]?.id ?? "confirm")
								}
							>
								Next
							</Button>
						)}
					</>
				) : phase === "run" ? (
					<>
						<Button onClick={onClose}>Close</Button>
						<Button variant="primary" loading disabled>
							Restoring…
						</Button>
					</>
				) : phase === "done" ? (
					<Button variant="primary" onClick={onClose}>
						Done
					</Button>
				) : (
					<>
						<Button onClick={onClose}>Close</Button>
						<Button variant="primary" onClick={retry}>
							Try again
						</Button>
					</>
				)
			}
		>
			<div className="stack-12" data-testid="bk-restore" data-phase={phase}>
				{phase === "form" ? (
					<>
						<ol className="bk-dots" aria-label="Steps">
							{RESTORE_STEPS.map((s, i) => (
								<li
									key={s.id}
									className={i === index ? "on" : i < index ? "done" : ""}
									aria-current={i === index ? "step" : undefined}
								>
									<span className="n">
										{i < index ? <Icon name="check" size="xs" /> : i + 1}
									</span>
									<span className="t">{s.label}</span>
								</li>
							))}
						</ol>
						<div className="bk-stepbody">
							<View item={item} draft={effective} update={update} ctx={ctx} />
						</div>
						{error ? (
							<Banner kind="error" title="The restore did not start">
								{error}
							</Banner>
						) : null}
					</>
				) : phase === "run" ? (
					<>
						{parts ? (
							<p className="bk-help" data-testid="bk-restore-part">
								Part {parts.jobIds.length} of {parts.total}: the parts run one
								after the other.
							</p>
						) : null}
						<JobSteps job={job} />
						<p className="bk-help">
							You can close this: the restore goes on in the background.
						</p>
					</>
				) : phase === "fail" ? (
					<>
						<JobSteps job={job} />
						<Banner kind="error" title="The restore failed">
							{failMessage}{" "}
							{isMachine(item) && effective.vm === "new"
								? "Nothing was changed on the existing machine."
								: replace
									? ""
									: `Nothing of ${item.name} was changed.`}
						</Banner>
					</>
				) : (
					<Result
						item={item}
						draft={effective}
						result={job?.result ?? null}
						config={config.data}
						dumps={dumpsAfterFiles(item, effective, point)}
						on={(box) => madeOn(box, machine, otherBoxes, serverName)}
					/>
				)}
			</div>
		</Dialog>
	);
}
