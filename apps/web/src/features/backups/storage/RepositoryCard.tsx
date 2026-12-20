import {
	DEFAULT_DOCKER_BACKUP_FOLDER,
	type DockerBackupSettings,
	type StorageView,
} from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useGo } from "@/components/shell/nav";
import { Badge } from "@/components/ui/badge";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Dialog } from "@/components/ui/dialog";
import { Kv } from "@/components/ui/kv";
import { PlaceLinks } from "@/components/ui/place-links";
import {
	ConfirmCancelledError,
	useRetryAfterConfirm,
} from "@/features/auth/ConfirmDialog";
import {
	FormFields,
	NAS_SHARES_HREF,
	NoBackupShare,
	SHARE_NOTE,
	TargetFields,
	targetOf,
	useBackupShares,
} from "@/features/backups/shared";
import { useJob } from "@/features/docker/JobLog";
import { refreshDockerBackups } from "@/features/settings/backups/dockerQueries";
import { errorText } from "@/features/settings/format";
import { trpcClient } from "@/lib/trpc";
import { formatBytes, formatDateTime, useZone } from "../shell/format";
import { plural } from "../shell/model";
import { PasswordOnceDialog } from "./PasswordOnceDialog";
import { describeRepositoryError } from "./repository-errors";

/** A failed repository call: what happened and what to do next; the server's own words are one click away. */
export function RepositoryError({ message }: { message: string }) {
	const problem = describeRepositoryError(message);
	return (
		<Banner kind="error" title={problem.title}>
			<PlaceLinks text={problem.next} />
			{problem.detail ? (
				<>
					{" "}
					<span className="dim t12">({problem.detail})</span>
				</>
			) : null}
		</Banner>
	);
}

/** "Change the place…": another share and folder is another repository. */
function PlaceDialog({
	settings,
	onClose,
}: {
	settings: DockerBackupSettings;
	onClose: () => void;
}) {
	const queryClient = useQueryClient();
	const retry = useRetryAfterConfirm();
	const shares = useBackupShares();
	const [target, setTarget] = useState(
		settings.target ?? { mount: "", folder: DEFAULT_DOCKER_BACKUP_FOLDER },
	);
	const [attempted, setAttempted] = useState(false);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();
	const chosen = targetOf(target);
	const save = async () => {
		setAttempted(true);
		if (!chosen) return;
		setBusy(true);
		setError(undefined);
		try {
			await retry(() =>
				trpcClient.backups.docker.update.mutate({ target: chosen }),
			);
			await refreshDockerBackups(queryClient);
			void queryClient.invalidateQueries({ queryKey: ["backups"] });
			onClose();
		} catch (cause) {
			if (!(cause instanceof ConfirmCancelledError)) setError(errorText(cause));
		} finally {
			setBusy(false);
		}
	};
	return (
		<Dialog
			open
			onOpenChange={(open) => !open && !busy && onClose()}
			title="Change the place"
			subtitle="The share and folder of the repository"
			icon="folder"
			size="md"
			footer={
				<>
					<Button onClick={onClose} disabled={busy}>
						Cancel
					</Button>
					<Button variant="primary" loading={busy} onClick={() => void save()}>
						Save the place
					</Button>
				</>
			}
		>
			<div className="stack-16">
				<Banner kind="info" title="Another place is another repository">
					After you save, create (or adopt) the repository at the new place
					before backups can run again. The old repository stays where it is.
				</Banner>
				<TargetFields
					idPrefix="bk-place"
					shares={(shares.data ?? []).map((s) => ({ name: s.name }))}
					value={target}
					onChange={setTarget}
					attempted={attempted}
				/>
				{error ? <RepositoryError message={error} /> : null}
			</div>
		</Dialog>
	);
}

/**
 * The repository: its state, share, folder and size; Check now; Show password… after a confirmation; Create repository (the
 * password is shown once and must be stored); Change the place…. Needs the Docker backups (`docker.backups`), which own the
 * repository on the server.
 */
export function RepositoryCard({
	storage,
	settings,
	manageable,
}: {
	storage: StorageView;
	settings: DockerBackupSettings | undefined;
	/** The host has the Docker backups feature: the repository can be made and changed here. */
	manageable: boolean;
}) {
	const go = useGo();
	const zone = useZone();
	const queryClient = useQueryClient();
	const retry = useRetryAfterConfirm();
	const shares = useBackupShares();
	const repo = storage.repository;
	const [target, setTarget] = useState<{ mount: string; folder: string }>();
	const [attempted, setAttempted] = useState(false);
	const [password, setPassword] = useState<{ value: string; first: boolean }>();
	const [busy, setBusy] = useState<"init" | "reveal" | "check">();
	const [error, setError] = useState<string>();
	const [checkJob, setCheckJob] = useState<string | null>(null);
	const [place, setPlace] = useState(false);
	const check = useJob(checkJob, { invalidate: [["backups"]] });
	const checking =
		checkJob !== null &&
		(check.job === null ||
			check.job.state === "queued" ||
			check.job.state === "running");

	const current = target ??
		settings?.target ?? { mount: "", folder: DEFAULT_DOCKER_BACKUP_FOLDER };
	const chosen = targetOf(current);
	const noShare = shares.data !== undefined && shares.data.length === 0;

	const guard = async (
		what: "init" | "reveal" | "check",
		run: () => Promise<void>,
	) => {
		setBusy(what);
		setError(undefined);
		try {
			await run();
		} catch (cause) {
			if (!(cause instanceof ConfirmCancelledError)) setError(errorText(cause));
		} finally {
			setBusy(undefined);
		}
	};

	const create = () =>
		guard("init", async () => {
			setAttempted(true);
			if (!chosen) return;
			const saved =
				settings?.target?.mount === chosen.mount &&
				settings.target.folder === chosen.folder;
			if (!saved)
				await retry(() =>
					trpcClient.backups.docker.update.mutate({ target: chosen }),
				);
			const made = await retry(() =>
				trpcClient.backups.docker.initRepository.mutate(),
			);
			setPassword({ value: made.password, first: true });
			await refreshDockerBackups(queryClient);
			void queryClient.invalidateQueries({ queryKey: ["backups"] });
		});

	const reveal = () =>
		guard("reveal", async () => {
			const shown = await retry(() =>
				trpcClient.backups.docker.revealPassword.mutate({}),
			);
			setPassword({ value: shown.password, first: false });
		});

	const checkNow = () =>
		guard("check", async () => {
			setCheckJob(null);
			const started = await trpcClient.backups.docker.verify.mutate();
			setCheckJob(started.jobId);
		});

	let body: React.ReactNode;
	let actions: React.ReactNode = null;
	if (repo.state === "no-share" || repo.state === "missing") {
		body = (
			<div className="stack-16" data-testid="bk-repo-empty">
				{noShare ? (
					<Banner
						kind="warn"
						title="No NAS share for backups yet"
						action={
							<Button size="sm" onClick={() => go(NAS_SHARES_HREF)}>
								Open Disk
							</Button>
						}
					>
						Add a NAS share in Disk and tick “Backups” for it. This page notices
						it without a reload.
					</Banner>
				) : (
					<>
						<p className="bk-p">
							No repository at the chosen place yet. Creating one makes a
							password that you must store: without it the backups cannot be
							restored.
						</p>
						<FormFields disabled={!manageable}>
							<TargetFields
								idPrefix="bk-repo"
								shares={(shares.data ?? []).map((s) => ({ name: s.name }))}
								value={current}
								onChange={setTarget}
								attempted={attempted}
							/>
							<p className="bk-help">{SHARE_NOTE}</p>
						</FormFields>
					</>
				)}
			</div>
		);
		actions = (
			<Button
				size="sm"
				variant="primary"
				icon="plus"
				loading={busy === "init"}
				{...(!manageable
					? {
							disabledReason:
								"The repository is made with the Docker backups, which are off on this host.",
						}
					: noShare
						? { disabledReason: "Add a NAS share for backups first." }
						: {})}
				onClick={() => void create()}
			>
				Create repository
			</Button>
		);
	} else {
		const ready = repo.state === "ready";
		body = (
			<div className="stack-16">
				<Kv
					compact
					items={[
						{
							k: "State",
							value: ready ? (
								<Badge kind="running" dot>
									Ready
								</Badge>
							) : (
								<Badge kind="error" dot>
									Not reachable
								</Badge>
							),
						},
						{ k: "Share", value: repo.share ?? "—" },
						{ k: "Folder", value: repo.folder ?? "—", mono: true },
						{
							k: "Path",
							value: settings?.repository.path ?? "—",
							mono: true,
						},
						{
							k: "Encryption",
							value: (
								<>
									AES-256, password protected{" "}
									<span className="dim">(restic)</span>
								</>
							),
						},
						{
							k: "Size",
							value:
								repo.bytes !== null ? (
									<>
										{formatBytes(repo.bytes)}{" "}
										<span className="dim">
											after deduplication
											{repo.snapshots !== null
												? `, ${plural(repo.snapshots, "backup")}`
												: ""}
										</span>
									</>
								) : (
									"—"
								),
						},
						{
							k: "Last check",
							value: !ready ? (
								<span className="dim">
									Cannot check while the share is not mounted
								</span>
							) : repo.lastCheckAt ? (
								<>
									{formatDateTime(repo.lastCheckAt, zone)}
									{repo.lastCheckOk === false ? (
										<span className="bad-t"> · found a problem</span>
									) : repo.lastCheckOk ? (
										<span className="dim"> · no problem found</span>
									) : null}
								</>
							) : (
								<span className="dim">Not checked yet</span>
							),
						},
					]}
				/>
				<p className="bk-help">
					The password was shown once, when the repository was created. Showing
					it again asks you to confirm it is you. Keep it outside neod: without
					it nothing can be restored, not even by neod.
				</p>
				{check.job && !checking && checkJob ? (
					check.job.state === "succeeded" ? (
						<Banner kind="success" title="Checked">
							{check.job.message ||
								"The repository and its newest backup are intact."}
						</Banner>
					) : (
						<Banner kind="error" title="The check found a problem">
							{check.job.message || "See the job log."}
						</Banner>
					)
				) : null}
				<div className="bk-save">
					<Button
						size="sm"
						icon="folder"
						{...(!manageable
							? { disabledReason: "The Docker backups are off on this host." }
							: {})}
						onClick={() => setPlace(true)}
					>
						Change the place…
					</Button>
				</div>
			</div>
		);
		actions = (
			<>
				<Button
					size="sm"
					icon="shield-check"
					loading={busy === "check" || checking}
					{...(!ready
						? { disabledReason: "The share is not mounted." }
						: !manageable
							? { disabledReason: "The Docker backups are off on this host." }
							: {})}
					onClick={() => void checkNow()}
				>
					Check now
				</Button>
				<Button
					size="sm"
					icon="key"
					loading={busy === "reveal"}
					{...(!manageable
						? { disabledReason: "The Docker backups are off on this host." }
						: {})}
					onClick={() => void reveal()}
				>
					Show password…
				</Button>
			</>
		);
	}
	return (
		<section aria-label="Repository">
			<Card
				title="Repository"
				subtitle="One restic repository holds neod, every machine and every stack."
				actions={actions}
			>
				{body}
				{error ? (
					<div className="bk-after">
						<RepositoryError message={error} />
					</div>
				) : null}
			</Card>
			{password ? (
				<PasswordOnceDialog
					password={password.value}
					first={password.first}
					onClose={() => setPassword(undefined)}
				/>
			) : null}
			{place && settings ? (
				<PlaceDialog settings={settings} onClose={() => setPlace(false)} />
			) : null}
		</section>
	);
}
