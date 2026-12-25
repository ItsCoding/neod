import type { BackupItemView, DumpEngine, RestorePointView } from "@neo/shared";
import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { Icon } from "@/components/icons";
import { NavLink } from "@/components/shell/nav";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/empty";
import { Field, Input, RadioCards } from "@/components/ui/fields";
import { Kv } from "@/components/ui/kv";
import { useRetryAfterConfirm } from "@/features/auth/ConfirmDialog";
import { errorText } from "@/features/settings/format";
import { trpcClient } from "@/lib/trpc";
import { useWatchJob } from "@/lib/use-watch-job";
import { BACKUPS_KEY, usePoints } from "../queries";
import { useBackupBlocker } from "../shell/BackupsFrame";
import { formatBytes, formatDateTime, useZone } from "../shell/format";
import { JobSteps } from "../shell/job-progress";
import { RESTORED_DIR, sortedPoints } from "./model";

// Restoring one database dump of a stack (B5): as a file, or loaded into the database. One small sheet; the words say exactly what
// the server does (`apps/server/src/backups/dumps/jobs.ts`).

export type DumpMode = "file" | "load";

export const ENGINE_NAME: Record<DumpEngine, string> = {
	postgres: "Postgres",
	mysql: "MySQL",
	mariadb: "MariaDB",
};

/** The text of "As a file". */
export const fileText = (service: string): string =>
	`The dump (${service}.sql.gz) is copied into a new folder of the restore area, which you can open in Files: ${RESTORED_DIR}. The database and the stack are not touched. Safe.`;

/** The text of "Load into the database". */
export const loadText = (service: string, stack: string): string =>
	`Loads the dump into the running database of ${service}. What the dump holds replaces what is in the database: databases (Postgres) and tables (MySQL, MariaDB) of the same names are dropped and created again from it, so anything written since this backup is lost. Databases and tables the dump does not hold stay. The other services of ${stack} are stopped meanwhile and started again after; ${service} is started for the load when it is stopped, and stopped again after. Nothing is kept aside.`;

/** The services of a backup that hold a dump of `service`, newest first. */
export const pointsWithDump = (
	points: readonly RestorePointView[],
	service: string,
): RestorePointView[] =>
	sortedPoints(points).filter((p) => p.dumps?.includes(service));

function useDumpRestore() {
	const retry = useRetryAfterConfirm();
	return useMutation({
		mutationFn: (input: {
			id: string;
			pointId: string;
			service: string;
			mode: DumpMode;
			confirm?: string;
		}) => retry(() => trpcClient.backups.items.dumpRestore.mutate(input)),
	});
}

export function DumpRestoreSheet({
	item,
	service,
	engine,
	onClose,
}: {
	item: BackupItemView;
	service: string;
	engine: DumpEngine;
	onClose: () => void;
}) {
	const zone = useZone();
	const blocker = useBackupBlocker();
	const points = usePoints(item.id);
	const restore = useDumpRestore();
	const [pointId, setPointId] = useState<string | null>(null);
	const [mode, setMode] = useState<DumpMode>("file");
	const [confirm, setConfirm] = useState("");
	const [jobId, setJobId] = useState<string | null>(null);
	const [error, setError] = useState<string>();
	const { job } = useWatchJob(jobId, { invalidate: [BACKUPS_KEY] });

	const withDump = pointsWithDump(points.data ?? [], service);
	// pinned as soon as the list is in: one that arrives later is offered, not taken, and a gone one is chosen again by hand
	const newest = withDump[0]?.pointId;
	if (pointId === null && newest) setPointId(newest);
	const chosen = pointId ?? newest ?? null;
	const point = withDump.find((p) => p.pointId === chosen);
	const gone = pointId !== null && points.data !== undefined && !point;
	const loading = mode === "load";
	const problem = blocker
		? blocker
		: !chosen || gone
			? "Choose a backup."
			: loading && confirm.trim() !== service
				? `Type ${service} to confirm.`
				: null;
	const failed = job?.state === "failed" || job?.state === "interrupted";
	const done = job?.state === "succeeded";
	const phase =
		jobId === null ? "form" : done ? "done" : failed ? "fail" : "run";

	const start = async () => {
		if (!chosen) return;
		setError(undefined);
		try {
			const started = await restore.mutateAsync({
				id: item.id,
				pointId: chosen,
				service,
				mode,
				...(loading ? { confirm: confirm.trim() } : {}),
			});
			setJobId(started.jobId);
		} catch (cause) {
			setError(errorText(cause));
		}
	};
	const result = job?.result ?? null;
	const restoredTo =
		typeof result?.restoredTo === "string" ? result.restoredTo : null;

	return (
		<Dialog
			open
			onOpenChange={(open) => !open && onClose()}
			title={`Restore the database of ${service}`}
			subtitle={`${item.name} · ${ENGINE_NAME[engine]}${point ? ` · ${formatDateTime(point.at, zone)}` : ""}`}
			icon="database"
			size="md"
			phone="full"
			footer={
				phase === "form" ? (
					<>
						<Button onClick={onClose}>Cancel</Button>
						<Button
							variant={loading ? "danger" : "primary"}
							solid={loading}
							icon="undo"
							loading={restore.isPending}
							{...(problem ? { disabledReason: problem } : {})}
							onClick={() => void start()}
						>
							{loading ? "Load into the database" : "Restore as a file"}
						</Button>
					</>
				) : phase === "run" ? (
					<>
						<Button onClick={onClose}>Close</Button>
						<Button variant="primary" loading disabled>
							{loading ? "Loading…" : "Restoring…"}
						</Button>
					</>
				) : phase === "done" ? (
					<Button variant="primary" onClick={onClose}>
						Done
					</Button>
				) : (
					<>
						<Button onClick={onClose}>Close</Button>
						<Button
							variant="primary"
							onClick={() => {
								setJobId(null);
								void start();
							}}
						>
							Try again
						</Button>
					</>
				)
			}
		>
			<div
				className="stack-12"
				data-testid="bk-dump-restore"
				data-phase={phase}
			>
				{phase === "form" ? (
					<>
						{blocker ? (
							<Banner kind="error" title="Restore is not possible now">
								{blocker}
							</Banner>
						) : null}
						{gone ? (
							<Banner
								kind="warn"
								title="The backup you had chosen is not there any more"
							>
								Choose another one. neod takes none by itself.
							</Banner>
						) : null}
						{points.isPending ? (
							<Skeleton lines={3} />
						) : points.isError ? (
							<Banner kind="error" title="Could not read the restore points">
								{errorText(points.error)}
							</Banner>
						) : withDump.length === 0 ? (
							<Banner kind="info" title="No backup holds this dump yet">
								Switch the dump of {service} on and back {item.name} up: the
								dump is taken before the files are copied.
							</Banner>
						) : (
							<>
								<p className="bk-q">Which backup?</p>
								<RadioCards
									name="bk-dump-point"
									value={chosen ?? ""}
									onValueChange={(id) => {
										// chosen again after the other one went: the name is typed for this one
										if (gone) setConfirm("");
										setPointId(id);
									}}
									options={withDump.map((p) => ({
										value: p.pointId,
										title: formatDateTime(p.at, zone),
										desc: [
											p.note ? `“${p.note}”` : null,
											p.bytes !== null ? formatBytes(p.bytes) : null,
											p.filesStopped
												? `${item.name} was stopped for the files`
												: `${item.name} ran while the files were copied`,
										]
											.filter(Boolean)
											.join(" · "),
										disabled: blocker !== null,
									}))}
								/>
								<p className="bk-q">What to do</p>
								<RadioCards
									name="bk-dump-mode"
									value={mode}
									onValueChange={(value) => {
										setMode(value as DumpMode);
										setConfirm("");
									}}
									options={[
										{
											value: "file",
											title: "As a file",
											desc: fileText(service),
										},
										{
											value: "load",
											title: "Load into the database",
											desc: loadText(service, item.name),
										},
									]}
								/>
								{loading ? (
									<>
										<Banner kind="warn" title="The database is replaced">
											Anything written to {service} after this backup is gone,
											and a dump cannot be undone: it is not a set of files.
										</Banner>
										<Field
											label={`Type ${service} to confirm`}
											htmlFor="bk-dump-confirm"
										>
											<Input
												id="bk-dump-confirm"
												mono
												autoComplete="off"
												spellCheck={false}
												placeholder={service}
												value={confirm}
												onChange={(event) => setConfirm(event.target.value)}
											/>
										</Field>
									</>
								) : (
									<p className="bk-help">Nothing that exists now is changed.</p>
								)}
								<Kv
									compact
									items={[
										{
											k: "From",
											value: `${item.name} · ${point ? formatDateTime(point.at, zone) : "the chosen backup"}`,
										},
										{
											k: "Where",
											value: loading
												? `Loaded into the database of ${service}; the other services of ${item.name} are stopped meanwhile`
												: `A file in the restore area: ${RESTORED_DIR}/…`,
										},
									]}
								/>
							</>
						)}
						{error ? (
							<Banner kind="error" title="The restore did not start">
								{error}
							</Banner>
						) : null}
					</>
				) : phase === "run" ? (
					<>
						<JobSteps job={job} />
						<p className="bk-help">
							You can close this: the restore goes on in the background.
						</p>
					</>
				) : phase === "fail" ? (
					<>
						<JobSteps job={job} />
						<Banner kind="error" title="The restore failed">
							{job?.message || "The restore did not finish."}{" "}
							{loading
								? `The other services of ${item.name} were started again unless the message above says otherwise.`
								: `Nothing of ${item.name} was changed.`}
						</Banner>
					</>
				) : loading ? (
					<>
						<Banner kind="success" title="The dump is loaded">
							{service} holds what the dump held. The other services of{" "}
							{item.name} run again.
						</Banner>
					</>
				) : (
					<>
						<Banner kind="success" title="The dump is ready">
							It is in {restoredTo ?? RESTORED_DIR} as {service}.sql.gz. The
							database was not touched.
						</Banner>
						<div className="bk-links">
							<NavLink
								className="btn btn-secondary"
								href={`/files?path=${encodeURIComponent(restoredTo ?? RESTORED_DIR)}`}
							>
								<Icon name="folder" />
								Open the folder in Files
							</NavLink>
						</div>
					</>
				)}
			</div>
		</Dialog>
	);
}
