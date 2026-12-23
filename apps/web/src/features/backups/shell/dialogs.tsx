import type {
	BackupItemView,
	BackupRunView,
	ItemConfig,
	ItemRunNowInput,
} from "@neo/shared";
import { type ReactNode, useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { ConfirmDialog, Dialog } from "@/components/ui/dialog";
import { Checkbox } from "@/components/ui/fields";
import { useToast } from "@/components/ui/toast";
import { errorText } from "@/features/settings/format";
import { useWatchJob } from "@/lib/use-watch-job";
import { DiskNote } from "../icloud/DiskNote";
import { useICloud } from "../icloud/queries";
import { ICloudRunPanel } from "../icloud/RunPanel";
import { BACKUPS_KEY, useItemActions, useItemConfig } from "../queries";
import { RestoreSheet } from "../restore/RestoreSheet";
import { blockerFor, useBackupBlocker } from "./BackupsFrame";
import { JobSteps } from "./job-progress";
import { goesSoon } from "./keep";
import { keepWords, runAllText, scheduleLine } from "./model";
import { NoteFields, useNoteValue } from "./NoteFields";

/** What a backup of the item takes in, one line each, from its configuration. */
export function includedLines(config: ItemConfig | undefined): string[] {
	if (!config) return [];
	if (config.kind === "stack") {
		return [
			...config.volumes
				.filter((v) => v.enabled && !v.nfs)
				.map((v) => `Volume ${v.name}`),
			...config.bindMounts
				.filter((b) => b.enabled && !b.problem)
				.map((b) => `Bind mount ${b.source}`),
			...(config.projectDir ? ["Project folder"] : []),
		];
	}
	if (config.kind === "host-folders") return config.paths;
	if (config.kind === "machine")
		return config.excludeDisks.length
			? [`All disks except ${config.excludeDisks.join(", ")}`]
			: ["All disks"];
	return [];
}

/** "Back up now" for one item: what goes in, then the steps of the running job and the result. */
export function BackUpNowDialog({
	item,
	onClose,
}: {
	item: BackupItemView;
	onClose: () => void;
}) {
	const shareBlocker = useBackupBlocker();
	const cloud = item.kind === "icloud";
	const blocker = blockerFor({ blocker: shareBlocker }, item.kind);
	const config = useItemConfig(item.id);
	const icloud = useICloud(cloud);
	const { runNow } = useItemActions();
	const [jobId, setJobId] = useState<string | null>(null);
	const form = useNoteValue({ note: "", keep: "auto" });
	const input: ItemRunNowInput = {
		id: item.id,
		...(form.note.trim() ? { note: form.note.trim() } : {}),
		...(form.keep !== "auto" ? { keep: form.keep } : {}),
	};
	const { job } = useWatchJob(jobId, { invalidate: [BACKUPS_KEY] });
	const running =
		jobId !== null &&
		(job === null || job.state === "queued" || job.state === "running");
	const ready = job?.state === "succeeded";
	const failed =
		job !== null && (job.state === "failed" || job.state === "interrupted");
	const lines = includedLines(config.data);
	const stops = config.data?.kind === "stack" && config.data.stopDuringBackup;
	return (
		<Dialog
			open
			onOpenChange={(open) => !open && onClose()}
			title="Back up now"
			subtitle={`${item.name} · to ${cloud ? "its archive folder" : "the backup repository"}`}
			icon="play"
			size="md"
			phone="full"
			footer={
				<>
					<Button onClick={onClose}>{ready ? "Done" : "Close"}</Button>
					{!ready ? (
						<Button
							variant="primary"
							icon="play"
							loading={runNow.isPending || running}
							disabled={blocker !== null || jobId !== null}
							onClick={() =>
								runNow.mutate(input, { onSuccess: (r) => setJobId(r.jobId) })
							}
						>
							{failed ? "Try again" : "Back up"}
						</Button>
					) : null}
				</>
			}
		>
			<div className="stack-12">
				{blocker ? (
					<Banner kind="error" title="Backups cannot run now">
						{blocker}
					</Banner>
				) : null}
				{runNow.data?.noteSaved === false ? (
					<Banner kind="warn" title="The note was not saved">
						The backup runs, but neither the note nor how long to keep it was
						stored. Set them from its row under Backups.
					</Banner>
				) : null}
				{item.kind === "machine" ? (
					<Banner kind="info" title={`${item.name} keeps running`}>
						While it runs, the guest is not frozen: the backup is
						crash-consistent, like pulling the plug. Unsaved data in the guest's
						memory is missing from it, and the filesystem may need a check when
						a restored copy boots. Disks are copied one after the other: with
						more than one disk each is as of its own moment. Shut the machine
						down, or leave the other disks out, for one point in time.
					</Banner>
				) : null}
				{item.kind === "neo" ? (
					<p className="bk-help">
						neod keeps running. The database is copied online with SQLite's
						backup, so the copy is consistent. Settings, stack files and notes
						files come with it.
					</p>
				) : null}
				{cloud ? (
					<>
						<p className="bk-help">
							neod signs in to Apple and copies what is new or changed. Nothing
							in the archive is deleted. A first copy can take days; you can
							close this.
						</p>
						{/* the first copy of a library is the one that fills a disk */}
						{jobId === null &&
						icloud.data?.account?.lastRun === null &&
						icloud.data.account.disk ? (
							<DiskNote disk={icloud.data.account.disk} />
						) : null}
						{jobId !== null ? <ICloudRunPanel steps={false} /> : null}
					</>
				) : null}
				{lines.length > 0 && jobId === null ? (
					<div className="bk-inbox">
						<b>In this backup</b>
						<ul>
							{lines.map((line) => (
								<li key={line}>
									<span>{line}</span>
								</li>
							))}
						</ul>
					</div>
				) : null}
				{stops && jobId === null ? (
					<Banner kind="info" title={`${item.name} is stopped for the copy`}>
						It is down while the copy runs and starts again by itself.
					</Banner>
				) : null}
				{!cloud && jobId === null ? (
					<NoteFields
						form={form}
						trigger="manual"
						retention={item.schedule.retention}
						help="A backup you start never pushes a scheduled one out."
					/>
				) : null}
				{jobId !== null ? <JobSteps job={job} /> : null}
				{ready ? (
					<Banner kind="success" title="The backup is ready">
						It is in {cloud ? "the archive folder" : "the repository"}.
					</Banner>
				) : null}
				{failed ? (
					<Banner kind="error" title="The backup failed">
						{job?.message || "The backup did not finish."}
					</Banner>
				) : null}
				{runNow.isError ? (
					<Banner kind="error" title="The backup did not start">
						{errorText(runNow.error)}
					</Banner>
				) : null}
			</div>
		</Dialog>
	);
}

/** "Turn on backups" for an item that never ran or is off: the schedule it will follow, and an optional first backup. */
export function TurnOnDialog({
	item,
	onClose,
}: {
	item: BackupItemView;
	onClose: () => void;
}) {
	const toast = useToast();
	const blocker = useBackupBlocker();
	const { setEnabled, runNow } = useItemActions();
	const [now, setNow] = useState(item.state === "never");
	const [error, setError] = useState<string>();
	const busy = setEnabled.isPending || runNow.isPending;
	const go = async () => {
		setError(undefined);
		try {
			await setEnabled.mutateAsync({ id: item.id, enabled: true });
			if (now) await runNow.mutateAsync({ id: item.id });
			toast(
				now
					? `Backups of ${item.name} are on; the first backup has started`
					: `Backups of ${item.name} are on`,
				{ kind: "success" },
			);
			onClose();
		} catch (cause) {
			setError(errorText(cause));
		}
	};
	return (
		<Dialog
			open
			onOpenChange={(open) => !open && !busy && onClose()}
			title="Turn on backups"
			subtitle={item.name}
			icon="power"
			size="sm"
			footer={
				<>
					<Button onClick={onClose} disabled={busy}>
						Cancel
					</Button>
					<Button
						variant="primary"
						icon="power"
						loading={busy}
						disabled={blocker !== null && now}
						onClick={() => void go()}
					>
						Turn on backups
					</Button>
				</>
			}
		>
			<div className="stack-12">
				<p className="bk-p">
					{item.name} will be backed up{" "}
					{scheduleLine(item.schedule, true, item.kind)}.
					{item.schedule.mode === "defaults"
						? " These are the defaults; you can give it its own schedule on its Schedule tab."
						: ""}
				</p>
				<Checkbox
					label="Back up now as well"
					desc="Start the first backup right away instead of waiting for the next planned time."
					checked={now}
					onChange={(event) => setNow(event.target.checked)}
				/>
				{blocker && now ? (
					<Banner kind="error" title="A backup cannot run now">
						{blocker}
					</Banner>
				) : null}
				{error ? (
					<Banner kind="error" title="Backups could not be turned on">
						{error}
					</Banner>
				) : null}
			</div>
		</Dialog>
	);
}

/** "Back up everything now": the items that are switched on, one after the other. */
export function RunAllDialog({
	items,
	onClose,
}: {
	items: readonly BackupItemView[];
	onClose: () => void;
}) {
	const toast = useToast();
	const blocker = useBackupBlocker();
	const { runAll } = useItemActions();
	const targets = items.filter((item) => item.enabled && !item.running);
	return (
		<Dialog
			open
			onOpenChange={(open) => !open && onClose()}
			title="Back up everything now"
			subtitle="One after the other, never two at once"
			icon="play"
			size="md"
			footer={
				<>
					<Button onClick={onClose}>Cancel</Button>
					<Button
						variant="primary"
						icon="play"
						loading={runAll.isPending}
						disabled={blocker !== null || targets.length === 0}
						onClick={() =>
							runAll.mutate(undefined, {
								onSuccess: (result) => {
									toast(runAllText(result), { kind: "success" });
									onClose();
								},
							})
						}
					>
						Back up everything
					</Button>
				</>
			}
		>
			<div className="stack-12">
				{blocker ? (
					<Banner kind="error" title="Backups cannot run now">
						{blocker}
					</Banner>
				) : null}
				{targets.length === 0 ? (
					<p className="bk-p">
						Nothing is switched on, or everything is running already.
					</p>
				) : (
					<ul className="bk-all">
						{targets.map((item) => (
							<li key={item.id}>
								<span>{item.name}</span>
								<em>
									{item.kind === "icloud"
										? "copies what is new, on its own"
										: keepWords(item.schedule.retention)}
								</em>
							</li>
						))}
					</ul>
				)}
				{runAll.isError ? (
					<Banner kind="error" title="The backups did not start">
						{errorText(runAll.error)}
					</Banner>
				) : null}
			</div>
		</Dialog>
	);
}

/** "Add note…" / "Edit note…" of one backup: the note and how long the backup stays. */
export function NoteDialog({
	item,
	run,
	label,
	onClose,
}: {
	item: BackupItemView;
	run: BackupRunView;
	label: string;
	onClose: () => void;
}) {
	const toast = useToast();
	const { setNote } = useItemActions();
	const form = useNoteValue({
		note: run.note ?? "",
		keep: run.keep ?? "auto",
	});
	const soon = goesSoon(form.keep, run, item.schedule.retention, Date.now());
	const save = () =>
		setNote.mutate(
			{ id: item.id, runId: run.id, note: form.note.trim(), keep: form.keep },
			{
				onSuccess: () => {
					toast("Saved", { kind: "success" });
					onClose();
				},
			},
		);
	return (
		<Dialog
			open
			onOpenChange={(open) => !open && !setNote.isPending && onClose()}
			title={run.note ? "Edit note" : "Add note"}
			subtitle={`${item.name} · ${label}`}
			icon="edit"
			size="sm"
			footer={
				<>
					<Button onClick={onClose} disabled={setNote.isPending}>
						Cancel
					</Button>
					<Button variant="primary" loading={setNote.isPending} onClick={save}>
						Save
					</Button>
				</>
			}
		>
			<form
				className="stack-12"
				onSubmit={(event) => {
					event.preventDefault();
					save();
				}}
			>
				<NoteFields
					form={form}
					trigger={run.trigger}
					retention={item.schedule.retention}
				/>
				{soon === "goes" ? (
					<Banner kind="warn" title="This backup is older than that">
						It goes with the next backup of {item.name}.
					</Banner>
				) : null}
				{soon === "may" ? (
					<Banner kind="warn" title="This backup may go soon">
						{run.trigger === "manual"
							? "It is older than that time."
							: "The rule decides about it again."}{" "}
						It may go with the next backup of {item.name}.
					</Banner>
				) : null}
				{setNote.isError ? (
					<Banner kind="error" title="The note was not saved">
						{errorText(setNote.error)}
					</Banner>
				) : null}
			</form>
		</Dialog>
	);
}

/** "Delete this backup?" for one restore point or run. */
export function DeletePointDialog({
	item,
	pointId,
	label,
	note,
	onClose,
}: {
	item: BackupItemView;
	pointId: string;
	label: string;
	note?: string | undefined;
	onClose: () => void;
}) {
	const toast = useToast();
	const { deletePoint } = useItemActions();
	return (
		<ConfirmDialog
			open
			onOpenChange={(open) => !open && onClose()}
			title="Delete this backup?"
			message={
				<>
					The backup of {item.name} from {label} is removed from the repository.
					This cannot be undone.
					{note ? <span className="bk-del-note">Note: {note}</span> : null}
				</>
			}
			confirmLabel="Delete backup"
			danger
			onConfirm={async () => {
				await deletePoint.mutateAsync({ id: item.id, pointId });
				toast("The backup was deleted", { kind: "success" });
			}}
		/>
	);
}

export type ItemDialog =
	| { kind: "run"; itemId: string }
	| { kind: "turn-on"; itemId: string }
	| { kind: "restore"; itemId: string; pointId?: string; paths?: string[] }
	| { kind: "run-all" }
	| {
			kind: "delete";
			itemId: string;
			pointId: string;
			label: string;
			note?: string | undefined;
	  }
	| { kind: "note"; itemId: string; run: BackupRunView; label: string };

/** The dialogs that rows, heroes and the Timeline open: one at a time, found by the item's id in the current list. */
export function ItemDialogs({
	dialog,
	items,
	onClose,
}: {
	dialog: ItemDialog | null;
	items: readonly BackupItemView[];
	onClose: () => void;
}): ReactNode {
	if (!dialog) return null;
	if (dialog.kind === "run-all")
		return <RunAllDialog items={items} onClose={onClose} />;
	const item = items.find((i) => i.id === dialog.itemId);
	if (!item) return null;
	if (dialog.kind === "run")
		return <BackUpNowDialog item={item} onClose={onClose} />;
	if (dialog.kind === "turn-on")
		return <TurnOnDialog item={item} onClose={onClose} />;
	if (dialog.kind === "delete")
		return (
			<DeletePointDialog
				item={item}
				pointId={dialog.pointId}
				label={dialog.label}
				note={dialog.note}
				onClose={onClose}
			/>
		);
	if (dialog.kind === "note")
		return (
			<NoteDialog
				item={item}
				run={dialog.run}
				label={dialog.label}
				onClose={onClose}
			/>
		);
	return (
		<RestoreSheet
			item={item}
			{...(dialog.pointId || dialog.paths
				? {
						initial: {
							...(dialog.pointId ? { pointId: dialog.pointId } : {}),
							...(dialog.paths ? { paths: dialog.paths } : {}),
						},
					}
				: {})}
			onClose={onClose}
		/>
	);
}

/** State and element of the open dialog: `open(...)` from a button, render `element` once on the page. */
export function useItemDialogs(items: readonly BackupItemView[]) {
	const [dialog, setDialog] = useState<ItemDialog | null>(null);
	return {
		open: setDialog,
		element: (
			<ItemDialogs
				dialog={dialog}
				items={items}
				onClose={() => setDialog(null)}
			/>
		),
	};
}
