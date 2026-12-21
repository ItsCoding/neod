import {
	NEO_RELEASE,
	type NeoUpdateRun,
	type NeoUpdateState,
	type NeoUpdateSummary,
} from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { NavLink } from "@/components/shell/nav";
import { Badge } from "@/components/ui/badge";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { ConfirmDialog } from "@/components/ui/dialog";
import { Empty, Skeleton } from "@/components/ui/empty";
import { Checkbox, Field, Textarea } from "@/components/ui/fields";
import { Kv } from "@/components/ui/kv";
import { Progress } from "@/components/ui/progress";
import { RetryButton } from "@/components/ui/retry-button";
import { ResponsiveTable } from "@/components/ui/table";
import { useToast } from "@/components/ui/toast";
import {
	ConfirmCancelledError,
	useRetryAfterConfirm,
} from "@/features/auth/ConfirmDialog";
import { formatBytes, formatDateTime } from "@/features/machines/format";
import { trpcClient } from "@/lib/trpc";
import { useRefreshWhenDone } from "@/lib/use-watch-job";
import { errorText } from "../format";
import {
	neoUpdateHistoryKey,
	neoUpdateKey,
	useNeoRunLog,
	useNeoUpdateHistory,
	useNeoUpdateState,
} from "./neoUpdateQueries";
import { useNeoUpload } from "./useNeoUpload";

const MANIFEST_MAX = NEO_RELEASE.MANIFEST_MAX_BYTES;
const SIGNATURE_MAX = NEO_RELEASE.SIGNATURE_MAX_BYTES;

/** The one line that says where the other updates went. */
function MaintenanceLink() {
	return (
		<p className="help">
			Updates for the host, machines and stacks are in{" "}
			<NavLink href="/maintenance/auto-update">
				Maintenance › Auto-update
			</NavLink>
			.
		</p>
	);
}

/**
 * The "neo" card of Settings > Updates: the running release, an upload of the next one with its signature, the preview, the
 * owner's go (the version typed, a signed-in session), the progress of the installer while neo restarts, the result
 * and its log, and the way back. The Updates page lists this component in `cards.ts`.
 */
export function NeoUpdateCard() {
	const state = useNeoUpdateState();
	const data = state.data;
	const history = useNeoUpdateHistory(data?.available === true);
	// a run that ends is in the history and the release shown changed: not after the next slow look
	useRefreshWhenDone(data?.active != null, [neoUpdateHistoryKey, neoUpdateKey]);
	if (!data) {
		return (
			<section aria-label="neod updates" className="stack-16">
				<MaintenanceLink />
				<Card title="neod" subtitle="The release of neod this host runs.">
					{state.isError ? (
						<Banner
							kind="error"
							title="Could not read the update state"
							action={
								<RetryButton
									loading={state.isFetching}
									onClick={() => void state.refetch()}
								/>
							}
						>
							{errorText(state.error)}
						</Banner>
					) : (
						<Skeleton kind="rows" lines={3} />
					)}
				</Card>
			</section>
		);
	}
	return (
		<section aria-label="neod updates" className="stack-16">
			<MaintenanceLink />
			<RunningCard data={data} reconnecting={state.isError} />
			{data.available ? (
				data.active ? (
					<ActiveRun run={data.active} reconnecting={state.isError} />
				) : (
					<>
						<UploadCard data={data} />
						{data.pending ? <PendingCard summary={data.pending} /> : null}
						{data.rollback ? (
							<RollbackCard data={data} rollback={data.rollback} />
						) : null}
					</>
				)
			) : (
				<Banner kind="info" title="neod cannot update itself on this host">
					Updating by upload needs the root helper and the installer of a real
					host. A development host shows the state only.
				</Banner>
			)}
			{history.data && history.data.length > 0 ? (
				<HistoryCard rows={history.data} />
			) : null}
		</section>
	);
}

// ---- what runs now, and the last result ----

function RunningCard({
	data,
	reconnecting,
}: {
	data: NeoUpdateState;
	reconnecting: boolean;
}) {
	const last = data.last;
	return (
		<Card
			title="neod"
			subtitle="The release of neod this host runs, and the ones kept for going back."
		>
			<Kv
				items={[
					{ k: "Running", value: data.runningVersion, mono: true },
					{ k: "Database migrations", value: String(data.runningMigrations) },
					{
						k: "Kept on this host",
						value:
							data.releases.length === 0
								? "Not known on this host"
								: data.releases.map((r) => (
										<span key={r.version} className="row g6 wrap-f">
											<span className="mono">{r.version}</span>
											{r.active ? <Badge kind="running">Running</Badge> : null}
										</span>
									)),
					},
				]}
			/>
			{last && !data.active ? <LastResult run={last} /> : null}
			{reconnecting && data.active ? (
				<p className="muted t12 mt8">
					neod is not answering right now; this page keeps asking.
				</p>
			) : null}
		</Card>
	);
}

function LastResult({ run }: { run: NeoUpdateRun }) {
	const [showLog, setShowLog] = useState(false);
	const log = useNeoRunLog(
		showLog || run.state === "failed" ? run.id : undefined,
		false,
	);
	const what =
		run.kind === "update"
			? `Update to ${run.toVersion}`
			: `Rollback to ${run.toVersion}`;
	return (
		<div className="mt16 stack-8">
			{run.state === "succeeded" ? (
				<Banner kind="success" title={`${what} finished`}>
					{formatDateTime(run.finishedAt ?? run.startedAt)}
				</Banner>
			) : (
				<Banner kind="error" title={`${what} did not finish`}>
					{run.message ?? "The installer reported a failure."}
				</Banner>
			)}
			{run.state === "succeeded" && !showLog ? (
				<Button size="sm" variant="ghost" onClick={() => setShowLog(true)}>
					Show the installer log
				</Button>
			) : null}
			{log.data && log.data.lines.length > 0 ? (
				<LogBox lines={log.data.lines} />
			) : null}
		</div>
	);
}

function LogBox({ lines }: { lines: string[] }) {
	return (
		<pre
			className="mono t12"
			role="log"
			aria-label="Installer log"
			// biome-ignore lint/a11y/noNoninteractiveTabindex: a scrollable log must be reachable by keyboard
			tabIndex={0}
			style={{
				maxHeight: 260,
				overflow: "auto",
				margin: 0,
				padding: 10,
				background: "var(--surface-2)",
				border: "1px solid var(--line)",
				borderRadius: 6,
				whiteSpace: "pre-wrap",
				wordBreak: "break-all",
			}}
		>
			{lines.join("\n")}
		</pre>
	);
}

// ---- a run in progress ----

function ActiveRun({
	run,
	reconnecting,
}: {
	run: NeoUpdateRun;
	reconnecting: boolean;
}) {
	const log = useNeoRunLog(run.state === "running" ? run.id : undefined, true);
	const verb = run.kind === "update" ? "Installing" : "Rolling back to";
	return (
		<Card
			title={`${verb} ${run.toVersion}`}
			subtitle={
				run.state === "preparing"
					? "Copying the database and handing the release to the root helper."
					: "The installer is running as root. neod restarts during this; machines, containers and terminal sessions keep running."
			}
		>
			<Progress indeterminate ariaLabel={`${verb} ${run.toVersion}`} />
			{reconnecting ? (
				<p className="muted t13 mt12">
					neod is restarting. This page reconnects by itself.
				</p>
			) : null}
			{log.data && log.data.lines.length > 0 ? (
				<div className="mt12">
					<LogBox lines={log.data.lines} />
				</div>
			) : null}
		</Card>
	);
}

// ---- upload ----

function readText(file: File): Promise<string> {
	return new Promise((resolve, reject) => {
		const reader = new FileReader();
		reader.onload = () => resolve(String(reader.result ?? ""));
		reader.onerror = () => reject(new Error("The file could not be read"));
		reader.readAsText(file);
	});
}

function UploadCard({ data }: { data: NeoUpdateState }) {
	const queryClient = useQueryClient();
	const retryAfterConfirm = useRetryAfterConfirm();
	const toast = useToast();
	const [file, setFile] = useState<File | null>(null);
	const [manifest, setManifest] = useState("");
	const [signature, setSignature] = useState("");
	const [signedError, setSignedError] = useState<string>();
	const { start, reset, progress } = useNeoUpload({
		onFinished: () => {
			void queryClient.invalidateQueries({ queryKey: neoUpdateKey });
			setFile(null);
			setManifest("");
			setSignature("");
		},
	});
	const busy = progress.phase === "uploading" || progress.phase === "checking";
	const waiting = data.upload;
	const matches = Boolean(
		waiting &&
			file &&
			waiting.fileName === file.name &&
			waiting.sizeBytes === file.size,
	);

	const chooseText = async (
		picked: File | undefined,
		max: number,
		set: (text: string) => void,
	) => {
		setSignedError(undefined);
		if (!picked) return;
		if (picked.size > max) {
			setSignedError("That file is too large to be part of a release.");
			return;
		}
		try {
			set(await readText(picked));
		} catch (error) {
			setSignedError(errorText(error));
		}
	};

	const discard = async () => {
		try {
			await retryAfterConfirm(() => trpcClient.neoUpdate.discard.mutate());
		} catch (error) {
			if (!(error instanceof ConfirmCancelledError))
				toast("Could not discard", { kind: "error", sub: errorText(error) });
			return;
		}
		reset();
		await queryClient.invalidateQueries({ queryKey: neoUpdateKey });
	};

	const pending = data.pending !== null;
	return (
		<Card
			title="Install a new release"
			subtitle="Upload the release tarball that was built for this host's architecture with its signed manifest and signature."
		>
			{pending ? (
				<p className="muted t13">
					A release is uploaded and checked (below). Discard it to upload
					another.
				</p>
			) : (
				<div className="stack-16">
					{waiting ? (
						<Banner
							kind="info"
							title={`An upload of ${waiting.fileName} is waiting`}
							action={
								<Button size="sm" onClick={() => void discard()}>
									Discard it
								</Button>
							}
						>
							{formatBytes(waiting.receivedBytes)} of{" "}
							{formatBytes(waiting.sizeBytes)} arrived. Pick the same file again
							to continue.
						</Banner>
					) : null}
					<Field
						label="Release tarball"
						htmlFor="neo-update-file"
						help={`neo-<version>-linux-<amd64 or arm64>.tar.gz, up to ${formatBytes(1024 ** 3)}.`}
					>
						<input
							id="neo-update-file"
							type="file"
							accept=".gz,.tgz,application/gzip,application/x-gzip"
							disabled={busy}
							onChange={(event) => {
								setFile(event.target.files?.[0] ?? null);
								if (progress.phase === "failed") reset();
							}}
						/>
					</Field>
					<Field
						label="Manifest"
						htmlFor="neo-update-manifest"
						help="The manifest.json file of the release."
						error={signedError}
					>
						<input
							id="neo-update-manifest"
							type="file"
							accept=".json,application/json"
							disabled={busy}
							onChange={(event) =>
								void chooseText(
									event.target.files?.[0],
									MANIFEST_MAX,
									setManifest,
								)
							}
						/>
					</Field>
					<Field
						label="Signature"
						htmlFor="neo-update-signature"
						help="The .minisig2 file next to it. neod checks it against the keys this host trusts before anything is unpacked."
					>
						<input
							id="neo-update-signature"
							type="file"
							accept=".minisig2"
							disabled={busy}
							onChange={(event) =>
								void chooseText(
									event.target.files?.[0],
									SIGNATURE_MAX,
									setSignature,
								)
							}
						/>
					</Field>
					{progress.phase !== "idle" ? (
						<div aria-live="polite">
							{progress.phase === "failed" ? (
								<Banner kind="error" title="The upload did not finish">
									{progress.error}
								</Banner>
							) : (
								<Progress
									label={
										progress.phase === "checking"
											? "Checking the release"
											: matches
												? "Uploading (continued)"
												: "Uploading"
									}
									right={`${formatBytes(progress.sentBytes)} of ${formatBytes(progress.totalBytes)}`}
									value={progress.sentBytes}
									max={Math.max(1, progress.totalBytes)}
									indeterminate={progress.phase === "checking"}
								/>
							)}
						</div>
					) : null}
					<div className="row g8 wrap-f">
						<Button
							variant="primary"
							icon="upload"
							disabled={busy || !file || manifest === "" || signature === ""}
							loading={busy}
							onClick={() =>
								file &&
								void start(
									file,
									manifest,
									signature,
									matches && waiting
										? {
												uploadId: waiting.uploadId,
												receivedBytes: waiting.receivedBytes,
											}
										: undefined,
								)
							}
						>
							{matches ? "Continue the upload" : "Upload and check"}
						</Button>
						{busy ? (
							<Button variant="ghost" onClick={reset}>
								Stop
							</Button>
						) : null}
					</div>
				</div>
			)}
		</Card>
	);
}

// ---- the preview and the owner's go ----

function PendingCard({ summary }: { summary: NeoUpdateSummary }) {
	const queryClient = useQueryClient();
	const retryAfterConfirm = useRetryAfterConfirm();
	const toast = useToast();
	const [confirming, setConfirming] = useState(false);
	const [busy, setBusy] = useState(false);
	const delta = summary.migrations - summary.runningMigrations;

	const install = async () => {
		setBusy(true);
		// A refusal reaches the confirm dialog, which stays open and shows it.
		try {
			await retryAfterConfirm(() =>
				trpcClient.neoUpdate.install.mutate({ confirm: summary.version }),
			);
			await queryClient.invalidateQueries({ queryKey: neoUpdateKey });
		} finally {
			setBusy(false);
		}
	};
	const discard = async () => {
		try {
			await retryAfterConfirm(() => trpcClient.neoUpdate.discard.mutate());
			await queryClient.invalidateQueries({ queryKey: neoUpdateKey });
		} catch (error) {
			if (!(error instanceof ConfirmCancelledError))
				toast("Could not discard", { kind: "error", sub: errorText(error) });
		}
	};

	return (
		<Card
			title={`Ready to install ${summary.version}`}
			subtitle="The signature is valid and the file is a complete release for this host."
			footer={
				<div className="row g8 wrap-f">
					<Button
						variant="primary"
						disabled={busy}
						onClick={() => setConfirming(true)}
					>
						{`Install ${summary.version}…`}
					</Button>
					<Button
						variant="ghost"
						disabled={busy}
						onClick={() => void discard()}
					>
						Discard
					</Button>
				</div>
			}
		>
			<Kv
				items={[
					{ k: "Version", value: summary.version, mono: true },
					{ k: "Built for", value: summary.arch },
					{
						k: "File",
						value: `${summary.fileName} (${formatBytes(summary.sizeBytes)})`,
					},
					{
						k: "SHA-256",
						value: summary.sha256,
						mono: true,
						copy: summary.sha256,
					},
					{
						k: "Database migrations",
						value:
							delta === 0
								? `${summary.migrations} (the same as now)`
								: `${summary.runningMigrations} now, ${summary.migrations} in this release`,
					},
				]}
			/>
			{delta > 0 ? (
				<div className="mt12">
					<Banner
						kind="info"
						title={`${delta} new database migration${delta === 1 ? "" : "s"}`}
					>
						The database is migrated when the new release starts. neod copies it
						first and keeps the last 3 copies, so a rollback can put the old
						data back.
					</Banner>
				</div>
			) : null}
			{delta < 0 ? (
				<div className="mt12">
					<Banner
						kind="warn"
						title="This release has fewer migrations than the database"
					>
						It is older than the release that runs now and may not be able to
						read the database. Go on only if you know why.
					</Banner>
				</div>
			) : null}
			<ConfirmDialog
				open={confirming}
				onOpenChange={setConfirming}
				title={`Install ${summary.version}?`}
				confirmLabel="Install update"
				confirmText={summary.version}
				message={
					<>
						The installer of this release runs as root on this host and replaces
						the running neod. That is root code from the file you uploaded:
						install only a release you built or trust. neod copies its database
						first, restarts, and this page reconnects. Machines, containers and
						terminal sessions keep running. Type the version to confirm.
					</>
				}
				onConfirm={install}
			/>
		</Card>
	);
}

// ---- the way back ----

function RollbackCard({
	data,
	rollback,
}: {
	data: NeoUpdateState;
	rollback: NonNullable<NeoUpdateState["rollback"]>;
}) {
	const queryClient = useQueryClient();
	const retryAfterConfirm = useRetryAfterConfirm();
	const [withDb, setWithDb] = useState(false);
	const [confirming, setConfirming] = useState(false);
	const needsCopy = rollback.needsDatabaseCopy;
	const copyMissing = needsCopy && rollback.dbCopy === null;
	const restore = needsCopy || withDb;

	const run = async () => {
		await retryAfterConfirm(() =>
			trpcClient.neoUpdate.rollback.mutate({
				confirm: rollback.version,
				restoreDatabase: restore,
			}),
		);
		await queryClient.invalidateQueries({ queryKey: neoUpdateKey });
	};

	return (
		<Card
			title={`Roll back to ${rollback.version}`}
			subtitle="Switches neod back to the release it replaced, without uploading anything."
			footer={
				<Button
					variant="danger"
					disabled={copyMissing}
					onClick={() => setConfirming(true)}
				>
					{`Roll back to ${rollback.version}…`}
				</Button>
			}
		>
			<Kv
				items={[
					{ k: "Goes back to", value: rollback.version, mono: true },
					{
						k: "Its database migrations",
						value: `${rollback.migrations} (running: ${data.runningMigrations})`,
					},
					{
						k: "Database copy",
						value: rollback.dbCopy ?? "None",
						mono: rollback.dbCopy !== null,
					},
				]}
			/>
			{needsCopy ? (
				<div className="mt12">
					<Banner
						kind="warn"
						title="That release cannot read the current database"
					>
						{copyMissing
							? "It has fewer migrations than the database and the copy made before the update is gone, so neod cannot roll back by itself. See install/README.md (Rollback) to do it by hand."
							: "It has fewer migrations than the database, so the rollback puts the copy made before the update back. Everything neod saved since the update is lost; a copy of the current database is kept first."}
					</Banner>
				</div>
			) : rollback.dbCopy ? (
				<div className="mt12">
					<Checkbox
						label="Also put the database copy back"
						desc="Only needed if the newer release changed data the old one mishandles. Everything saved since the update is lost; a copy of the current database is kept first."
						checked={withDb}
						onChange={(event) => setWithDb(event.target.checked)}
					/>
				</div>
			) : null}
			<ConfirmDialog
				open={confirming}
				onOpenChange={setConfirming}
				title={`Roll back to ${rollback.version}?`}
				danger
				confirmLabel="Roll back neod"
				confirmText={rollback.version}
				message={
					<>
						neod stops, points back at {rollback.version}
						{restore ? ", restores the database copy" : ""} and starts again.
						This page reconnects. Machines, containers and terminal sessions
						keep running. Type the version to confirm.
					</>
				}
				onConfirm={run}
			/>
		</Card>
	);
}

// ---- history ----

function RunBadge({ run }: { run: NeoUpdateRun }) {
	if (run.state === "succeeded")
		return (
			<Badge kind="success" dot>
				Done
			</Badge>
		);
	if (run.state === "failed")
		return (
			<Badge kind="error" dot>
				Failed
			</Badge>
		);
	return <Badge kind="running">Running</Badge>;
}

function HistoryCard({ rows }: { rows: NeoUpdateRun[] }) {
	return (
		<Card title="History" subtitle="Updates and rollbacks, newest first." flush>
			<ResponsiveTable
				rows={rows}
				rowKey={(r) => r.id}
				empty={
					<Empty
						icon="package"
						title="Nothing yet"
						text="Updates and rollbacks show up here."
					/>
				}
				columns={[
					{
						key: "when",
						label: "When",
						render: (r) => formatDateTime(r.startedAt),
					},
					{
						key: "what",
						label: "What",
						render: (r) => (
							<span>
								{r.kind === "update" ? "Update" : "Rollback"}{" "}
								<span className="mono">
									{r.fromVersion} → {r.toVersion}
								</span>
							</span>
						),
					},
					{
						key: "state",
						label: "Result",
						render: (r) => <RunBadge run={r} />,
					},
				]}
				title={(r) =>
					`${r.kind === "update" ? "Update" : "Rollback"} to ${r.toVersion}`
				}
				sub={(r) => formatDateTime(r.startedAt)}
				trail={(r) => <RunBadge run={r} />}
			/>
		</Card>
	);
}
